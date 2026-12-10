import { ArrayType, ObjectType, RuntimeType, LiteralType } from "../runtimeTypes";
import {
    Expression, ParameterExpression, LambdaExpression, CallExpression, PropertyExpression, ObjectExpression,
    BinaryExpression, ConstantExpression,
} from "../linq/expressions";
import { ProjectionExpression } from "../linq/expressions.sql";
import { Connector } from "../connection/connector";
import { bindAndOptimize, bindOptimizeSecured, loadedTypeCaches } from "../table";
import { buildTranslateResult } from "../linq/translatorBuilder";
import { Query } from "../query";
import { BuildExpressionContext, ExpressionBox, buildLite } from "./tokenExpressions";
import { QueryToken, CollectionElementToken, CollectionNestedToken, CollectionToArrayToken, toArrayDistinct, AggregateToken } from "../../data/dynamicQuery/tokens";
import { Filter, Order, Column, OrderTypeKeys, Pagination, QueryRequest } from "./requests";
import { DEnumerable, DEnumerableCount } from "./dEnumerable";

// Port of Signum's `DQueryable<T>` (DynamicQuery/DQueryable.cs). A query paired with its
// BuildExpressionContext (the token → expression replacements), threaded through a fluent pipeline —
// selectMany / where / orderBy / select / tryPaginate — exactly as Signum's DQueryable extension
// methods do. This is a USER-FACING authoring API (apps write manual queries with it, cf. Southwind
// CustomersLogic), not just an engine detail; hence the faithful class + method shape.
//
// altea difference: Signum's DQueryable wraps an `IQueryable`; altea wraps the query-AST
// `Expression` (what map/filter/flatMap build), since altea's `Query<T>` carries `.expression`.
export class DQueryable {
    constructor(
        public readonly query: Expression,
        public readonly context: BuildExpressionContext,
    ) { }

    // Seed the context off the entity root: the query IS the entity, so its entity-root token (keyed
    // "") maps to the row itself. Navigations ("Name", "Customer.Name") build off it. No projected
    // tuple — the query's shape is the reflected entity/model type (Signum's ToDQueryable over
    // `Database.Query<T>()`). The "" replacement lets the pipeline (selectMany/groupBy) thread the row.
    // The ergonomic entry is `query.toDQueryable()` (augmented onto Query below); this static takes the
    // raw element type + expression for callers that hold those directly.
    static fromEntity(elementType: RuntimeType, sourceExpression: Expression): DQueryable {
        const pe = new ParameterExpression("e", elementType);
        const replacements = new Map<string, ExpressionBox>([["", new ExpressionBox(pe)]]);
        return new DQueryable(sourceExpression, new BuildExpressionContext(elementType, pe, replacements));
    }

    // ---- SelectMany (Signum's DQueryable.SelectMany + SelectManyConstructor) ------------------
    // Expands each collection with a flatMap and seeds its element token in the replacements. See
    // the divergence note in queryExpansion history: this uses a plain flatMap → CROSS APPLY
    // (empty-collection owners dropped) rather than Signum's DefaultIfEmpty → OUTER APPLY.
    selectMany(elementTokens: CollectionElementToken[]): DQueryable {
        let dq: DQueryable = this;
        for (const cet of elementTokens)
            dq = dq.selectManyOne(cet);
        return dq;
    }

    private selectManyOne(cet: CollectionElementToken): DQueryable {
        const outerParam = this.context.parameter;
        const collection = cet.parent!.buildExpression(this.context);
        const elemType = (collection.type as ArrayType).elementType as RuntimeType;
        const elemParam = new ParameterExpression("_elem", elemType);

        // Signum's DQueryable.SelectMany uses the 2-arg SelectMany + DefaultIfEmpty → OUTER APPLY: the
        // outer keys (the prior replacements) come from the OUTER row via the result selector, so an
        // empty collection keeps the owner (populated) with a null element — not a whole-null row.
        const collWithDefault = new CallExpression(new PropertyExpression(collection, "defaultIfEmpty"), [], collection.type);
        const collectionSelector = new LambdaExpression([outerParam], collWithDefault);

        const keys = [...this.context.replacements.keys()];
        const props: Record<string, Expression> = {};
        keys.forEach((k, i) => { props["c" + i] = this.context.replacements.get(k)!.rawExpression; }); // reference the OUTER param
        const elemSlot = "c" + keys.length;
        props[elemSlot] = buildLite(elemParam);
        const tuple = new ObjectExpression(props);
        const resultSelector = new LambdaExpression([outerParam, elemParam], tuple);

        const flatMap = new CallExpression(new PropertyExpression(this.query, "flatMap"),
            [collectionSelector, resultSelector], new ArrayType(tuple.type));

        const tupleParam = new ParameterExpression("_t", tuple.type as ObjectType);
        const newReplacements = new Map<string, ExpressionBox>();
        keys.forEach((k, i) => newReplacements.set(k, new ExpressionBox(new PropertyExpression(tupleParam, "c" + i))));
        newReplacements.set(cet.fullKey(), new ExpressionBox(new PropertyExpression(tupleParam, elemSlot)));

        return new DQueryable(flatMap, new BuildExpressionContext(tuple.type, tupleParam, newReplacements, this.context.filters));
    }

    // ---- Where (Signum's DQueryable.Where + GetPredicateExpression) ---------------------------
    where(filters: Filter[]): DQueryable {
        if (filters.length === 0)
            return this;
        // A filter over a Nested token filters the nested list, not the rows: `select` applies it.
        const predicate = getPredicateExpression(this.context, filters.filter(f => f.getDeepestNestedToken() == undefined));
        if (predicate == undefined)
            return new DQueryable(this.query, this.context.andFilters(filters));
        const filtered = new CallExpression(new PropertyExpression(this.query, "filter"), [predicate], this.query.type);
        return new DQueryable(filtered, this.context.andFilters(filters));
    }

    // ---- OrderBy (Signum's DQueryable.OrderBy + CreateOrderLambda) ----------------------------
    orderBy(orders: Order[], pagination?: Pagination): DQueryable {
        const q = applyOrders(this.query, orders.filter(o => o.token.hasNested() == undefined), this.context);

        // An order over a Nested token sorts the nested list, not the rows: `select` applies it.
        if (orders.some(o => o.token.hasNested() != undefined))
            return new DQueryable(q, this.context.andOrders(orders, pagination));

        return new DQueryable(q, this.context);
    }

    // ---- Select (Signum's DQueryable.Select + SelectTupleConstructor) -------------------------
    // Projects the given column tokens into a `{ c0, c1, … }` tuple and returns a context whose
    // replacements resolve each token to its tuple slot.
    select(columns: (QueryToken | Column)[]): DQueryable {
        const tokens = columns.map(c => c instanceof Column ? c.token : c);
        if (tokens.some(t => t.hasNested() != undefined))
            return this.selectWithNestedQueries(tokens);

        const props: Record<string, Expression> = {};
        tokens.forEach((t, i) => { props["c" + i] = this.buildColumn(t, this.context); });
        const tuple = new ObjectExpression(props);

        const selector = new LambdaExpression([this.context.parameter], tuple);
        const mapped = new CallExpression(new PropertyExpression(this.query, "map"), [selector], new ArrayType(tuple.type));

        const tupleParam = new ParameterExpression("_s", tuple.type as ObjectType);
        const newReplacements = new Map<string, ExpressionBox>();
        tokens.forEach((t, i) => newReplacements.set(t.fullKey(), new ExpressionBox(new PropertyExpression(tupleParam, "c" + i))));

        return new DQueryable(mapped, new BuildExpressionContext(tuple.type, tupleParam, newReplacements, this.context.filters));
    }

    private buildColumn(t: QueryToken, context: BuildExpressionContext): Expression {
        const cta = t.hasToArray();
        // An entity-column token (the RootToken added by AutoDynamicQuery) projects as a Lite, like
        // Signum's Entity column / BuildLiteNullifyUnwrapPrimaryKey — its buildExpression yields the
        // raw row entity, so wrap it in buildLite. Idempotent for value/already-lite columns.
        return cta != undefined ? this.buildToArray(t, cta, context)
            : t.isEntity() ? buildLite(t.buildExpression(context))
                : t.buildExpression(context);
    }

    // ---- Select with nested queries (Signum's SelectTupleWithNestedQueriesConstructor) --------
    // The columns under a Nested token become a list of tuples, one list per row, built by a correlated
    // sub-query over the collection. Nested tokens nest: a list's tuple can hold further lists.
    private selectWithNestedQueries(tokens: QueryToken[]): DQueryable {
        const groups = new Map<string, NestedNode>();
        const groupOf = (nested: CollectionNestedToken | undefined): NestedNode => {
            const key = nested?.fullKey() ?? "";
            let node = groups.get(key);
            if (node == undefined)
                groups.set(key, node = { nested, tokens: [], children: [] });
            return node;
        };

        for (const t of tokens)
            groupOf(t.hasNested()).tokens.push(t);

        const root = groupOf(undefined);
        for (const node of [...groups.values()]) {
            if (node.nested == undefined)
                continue;

            let parent = root;
            for (let p = node.nested.parent; p != undefined; p = p.parent) {
                const found = p instanceof CollectionNestedToken ? groups.get(p.fullKey()) : undefined;
                if (found != undefined) {
                    parent = found;
                    break;
                }
            }
            parent.children.push(node);
        }

        const filters = new Map<string, Filter[]>();
        for (const f of this.context.filters) {
            const nested = f.getDeepestNestedToken();
            if (nested != undefined)
                filters.set(nested.fullKey(), [...(filters.get(nested.fullKey()) ?? []), f]);
        }

        const orders = new Map<string, Order[]>();
        for (const o of this.context.orders) {
            const nested = o.token.hasNested();
            if (nested != undefined)
                orders.set(nested.fullKey(), [...(orders.get(nested.fullKey()) ?? []), o]);
        }

        const { selector, context } = this.nestedQueryConstructor(this.context, root, filters, orders);
        const mapped = new CallExpression(new PropertyExpression(this.query, "map"), [selector], new ArrayType(selector.body.type));
        return new DQueryable(mapped, context);
    }

    private nestedQueryConstructor(context: BuildExpressionContext, node: NestedNode,
        filters: Map<string, Filter[]>, orders: Map<string, Order[]>): { selector: LambdaExpression, context: BuildExpressionContext } {

        const expressions = node.tokens.map(t => this.buildColumn(t, context));
        const subContexts: BuildExpressionContext[] = [];

        for (const child of node.children) {
            const cet = child.nested!;

            let collection = this.getCollectionExpression(context, cet.parent!);
            const elemType = (collection.type as ArrayType).elementType as RuntimeType;
            const elemParam = new ParameterExpression("_n", elemType);

            const subQueryCtx = new BuildExpressionContext(elemType, elemParam,
                new Map([[cet.fullKey(), new ExpressionBox(buildLite(elemParam), undefined, cet)]]),
                context.filters, context.orders, context.pagination);

            const predicate = getPredicateExpression(subQueryCtx, filters.get(cet.fullKey()) ?? []);
            if (predicate != undefined)
                collection = new CallExpression(new PropertyExpression(collection, "filter"), [predicate], collection.type);

            const myOrders = orders.get(cet.fullKey());
            if (myOrders != undefined && !(context.pagination instanceof Pagination.All))
                collection = applyOrders(collection, myOrders, subQueryCtx);

            const sub = this.nestedQueryConstructor(subQueryCtx, child, filters, orders);

            const tupleArray = new ArrayType(sub.selector.body.type);
            const select = new CallExpression(new PropertyExpression(collection, "map"), [sub.selector], tupleArray);

            expressions.push(new CallExpression(new PropertyExpression(select, "toArray"), [], tupleArray));
            subContexts.push(sub.context);
        }

        const props: Record<string, Expression> = {};
        expressions.forEach((e, i) => { props["c" + i] = e; });
        const tuple = new ObjectExpression(props);

        const tupleParam = new ParameterExpression("_s", tuple.type as ObjectType);
        const replacements = new Map<string, ExpressionBox>();
        node.tokens.forEach((t, i) =>
            replacements.set(t.fullKey(), new ExpressionBox(new PropertyExpression(tupleParam, "c" + i), undefined, t)));
        node.children.forEach((child, i) =>
            replacements.set(child.nested!.fullKey(), new ExpressionBox(
                new PropertyExpression(tupleParam, "c" + (i + node.tokens.length)), subContexts[i], child.nested)));

        return {
            selector: new LambdaExpression([context.parameter], tuple),
            context: new BuildExpressionContext(tuple.type, tupleParam, replacements, context.filters, context.orders, context.pagination),
        };
    }

    // Signum's GetCollectionExpression. An Element ancestor that is not multiplied into the rows (nothing
    // else of it is shown) is flattened here instead, inside the nested list.
    private getCollectionExpression(context: BuildExpressionContext, collectionToken: QueryToken): Expression {
        let cetParent: CollectionElementToken | undefined;
        for (let p: QueryToken | undefined = collectionToken; p != undefined && cetParent == undefined; p = p.parent)
            if (p instanceof CollectionElementToken)
                cetParent = p;

        if (cetParent == undefined || context.replacements.has(cetParent.fullKey()))
            return collectionToken.buildExpression(context);

        const subCollection = this.getCollectionExpression(context, cetParent.parent!);
        const elemType = (subCollection.type as ArrayType).elementType as RuntimeType;
        const elemParam = new ParameterExpression("_e", elemType);

        const subQueryCtx = new BuildExpressionContext(elemType, elemParam,
            new Map([[cetParent.fullKey(), new ExpressionBox(buildLite(elemParam))]]),
            context.filters, context.orders, context.pagination);

        const inner = collectionToken.buildExpression(subQueryCtx);

        return new CallExpression(new PropertyExpression(subCollection, "flatMap"),
            [new LambdaExpression([elemParam], inner)], inner.type);
    }

    // Signum's BuildToArrayExpression: the leaf's values over the collection, as an ARRAY sub-query
    // (`collection[.flatMap(…)].map(leaf)[.distinct()].top(n).toArray()`); the client formats each element.
    private buildToArray(token: QueryToken, cta: CollectionToArrayToken, context: BuildExpressionContext): Expression {
        let query = cta.parent!.buildExpression(context);
        let subCtx = elementContext(query, cta, context);

        const elements: CollectionElementToken[] = [];
        for (let p: QueryToken | undefined = token; p != undefined && p !== cta; p = p.parent)
            if (p instanceof CollectionElementToken)
                elements.unshift(p);

        for (const ce of elements) {
            const collection = ce.parent!.buildExpression(subCtx);
            query = new CallExpression(new PropertyExpression(query, "flatMap"),
                [new LambdaExpression([subCtx.parameter], collection)], collection.type);
            subCtx = elementContext(query, ce, context);
        }

        const body = token.buildExpression(subCtx);
        if (body !== subCtx.parameter)
            query = new CallExpression(new PropertyExpression(query, "map"),
                [new LambdaExpression([subCtx.parameter], body)], new ArrayType(body.type));

        if (toArrayDistinct(cta.toArrayType))
            query = new CallExpression(new PropertyExpression(query, "distinct"), [], query.type);

        query = new CallExpression(new PropertyExpression(query, "top"),
            [new ConstantExpression(CollectionToArrayToken.maxToArrayValues, LiteralType.number)], query.type);

        return new CallExpression(new PropertyExpression(query, "toArray"), [], query.type);
    }

    // ---- GroupBy (Signum's DQueryable.GroupBy) ------------------------------------------------
    // Groups by the key tokens and computes the aggregate tokens over each group. Builds
    //   source.groupBy(row => { k0, k1, … }).map(g => { k0: g.key.k0, …, a0: <agg over g.elements>, … })
    // (altea has no result-selector groupBy overload — it's `groupBy(key).map(g => …)`). The new
    // context resolves each key token to `gr.kI` and each aggregate token to `gr.aI`.
    groupBy(keyTokens: QueryToken[], aggregateTokens: AggregateToken[]): DQueryable {
        // A COLLECTION can't be a group key — grouping on an array compares whole arrays, so every row is
        // its own group and the "grouped" result is just the unfiltered table with Count = 1 (what a chart
        // dimension bound to `Product.additionalInformation` produced: 77 groups of 1, no error). Signum
        // rejects it earlier and more broadly (QueryUtils.CanColumn: "You can not add collections as
        // columns"); altea DOES allow a collection as a plain column (it renders as the joined toStr — see
        // FinderRules' "Collection" rule), so the check lands here, on the group path only. Continue the
        // sequence (`.Any` / `.Element`) to group by the elements instead.
        const collections = keyTokens.filter(t => t.type.array);
        if (collections.length > 0)
            throw new Error(`You can not group by collections, continue the sequence: ${collections.map(t => t.fullKey()).join(", ")}`);

        // Signum's GetRootKeyTokens: a key dominated by another key is functionally determined by it
        // (`Customer.Name` given `Customer`), so it's dropped from the GROUP BY and recovered as a
        // constant read off the group's key. Only the root keys become real GROUP BY columns.
        const rootKeys = getRootKeyTokens(keyTokens);
        const redundantKeys = keyTokens.filter(t => !rootKeys.includes(t));

        // Key selector over ROOT keys only: row => { k0: root0, k1: root1, … }
        const keyProps: Record<string, Expression> = {};
        rootKeys.forEach((t, i) => { keyProps["k" + i] = t.buildExpression(this.context); });
        const keyTuple = new ObjectExpression(keyProps);
        const keyLambda = new LambdaExpression([this.context.parameter], keyTuple);

        const groupingType = new ObjectType({ key: keyTuple.type, elements: new ArrayType(this.context.elementType) });
        const groupBy = new CallExpression(new PropertyExpression(this.query, "groupBy"), [keyLambda], new ArrayType(groupingType));

        const gParam = new ParameterExpression("g", groupingType);
        const gKey = new PropertyExpression(gParam, "key");
        const gElements = new PropertyExpression(gParam, "elements");

        // A temp context resolving each root key to its key-tuple slot, so a redundant key navigates
        // off the group's key (`g.key.k0.name`) — the constant-per-group value.
        const tempReplacements = new Map<string, ExpressionBox>();
        rootKeys.forEach((t, i) => tempReplacements.set(t.fullKey(), new ExpressionBox(new PropertyExpression(gKey, "k" + i))));
        // (Param is unused — a redundant key's chain hits a root-key replacement before the param.)
        const tempContext = new BuildExpressionContext(keyTuple.type, gParam, tempReplacements);

        // Result selector: one slot per root key, redundant key, and aggregate (all named cN so the
        // grouped context resolves any requested column token by fullKey).
        const entries: { token: QueryToken; expr: Expression }[] = [
            ...rootKeys.map((t, i) => ({ token: t, expr: new PropertyExpression(gKey, "k" + i) as Expression })),
            ...redundantKeys.map(t => ({ token: t, expr: t.buildExpression(tempContext) })),
            ...aggregateTokens.map(at => ({ token: at as QueryToken, expr: at.buildAggregate(gElements, this.context) })),
        ];
        const resultProps: Record<string, Expression> = {};
        entries.forEach((e, i) => { resultProps["c" + i] = e.expr; });
        const resultTuple = new ObjectExpression(resultProps);
        const resultLambda = new LambdaExpression([gParam], resultTuple);
        const mapped = new CallExpression(new PropertyExpression(groupBy, "map"), [resultLambda], new ArrayType(resultTuple.type));

        const grParam = new ParameterExpression("gr", resultTuple.type as ObjectType);
        const replacements = new Map<string, ExpressionBox>();
        entries.forEach((e, i) => replacements.set(e.token.fullKey(), new ExpressionBox(new PropertyExpression(grParam, "c" + i))));
        return new DQueryable(mapped, new BuildExpressionContext(resultTuple.type, grParam, replacements, this.context.filters));
    }

    // ---- TryPaginate (Signum's DQueryable.TryPaginate) ----------------------------------------
    tryPaginate(pagination: Pagination): DQueryable {
        if (pagination instanceof Pagination.Firsts)
            return this.top(pagination.topElements);
        if (pagination instanceof Pagination.Paginate)
            return this.skip(pagination.skip()).top(pagination.elementsPerPage);
        return this; // All
    }

    private top(n: number): DQueryable {
        return new DQueryable(new CallExpression(new PropertyExpression(this.query, "top"), [new ConstantExpression(n)], this.query.type), this.context);
    }
    private skip(n: number): DQueryable {
        return new DQueryable(new CallExpression(new PropertyExpression(this.query, "skip"), [new ConstantExpression(n)], this.query.type), this.context);
    }

    // ---- Terminals ----------------------------------------------------------------------------

    // Bind the built query to a fully-optimised ProjectionExpression (for inspection / SQL dump). No row
    // filter here — execution goes through bindOptimizeSecured (the LINQ provider) which applies it.
    bindProjection(): ProjectionExpression {
        const connector = Connector.current();
        return bindAndOptimize(this.query, connector.schema, connector.isPostgres, /* alreadySimplified */ true,
            loadedTypeCaches(connector.schema), /* rowFilters */ false);
    }

    // The `<query>.count()` aggregate over the built query (Signum's Untyped.Count).
    private countCall(): Expression {
        return new CallExpression(new PropertyExpression(this.query, "count"), [], LiteralType.number);
    }
    bindCountProjection(): ProjectionExpression {
        const connector = Connector.current();
        return bindAndOptimize(this.countCall(), connector.schema, connector.isPostgres, true,
            loadedTypeCaches(connector.schema), /* rowFilters */ false);
    }
    async countAsync(signal?: AbortSignal): Promise<number> {
        const connector = Connector.current();
        const projection = await bindOptimizeSecured(this.countCall(), connector.schema, connector.isPostgres, /* alreadySimplified */ true);
        return await buildTranslateResult(projection, connector.isPostgres).execute(signal) as number;
    }

    // Execute the built query and return the raw projected rows. Binds via the LINQ provider's
    // bindOptimizeSecured so row-level security is applied — the dynamic-query layer stays unaware of it.
    async executeAsync(signal?: AbortSignal): Promise<unknown[]> {
        const connector = Connector.current();
        const projection = await bindOptimizeSecured(this.query, connector.schema, connector.isPostgres, /* alreadySimplified */ true);
        return await buildTranslateResult(projection, connector.isPostgres).execute(signal) as unknown[];
    }

    // Materialise into the in-memory arm (Signum's DQueryable.ToDEnumerable): execute the query and
    // wrap the rows + context so they can be combined (Concat) / re-ordered / paginated in memory.
    async toDEnumerable(signal?: AbortSignal): Promise<DEnumerable> {
        return new DEnumerable(await this.executeAsync(signal), this.context);
    }

    // SQL-side pagination (Signum's TryPaginate on DQueryable): apply TOP / OFFSET-FETCH to the query,
    // execute the single page, and get the total via a separate COUNT — skipping the COUNT when the
    // returned page is short (we've reached the end). Returns a materialised DEnumerableCount.
    // Note: no OrderAlsoByKeys yet (stable tie-break for pagination) — see TODO.md.
    async tryPaginateAsync(pagination: Pagination, signal?: AbortSignal): Promise<DEnumerableCount> {
        if (pagination instanceof Pagination.Firsts) {
            const rows = await this.top(pagination.topElements).executeAsync(signal);
            return new DEnumerableCount(rows, this.context, undefined);
        }
        if (pagination instanceof Pagination.Paginate) {
            const size = pagination.elementsPerPage;
            const offset = pagination.skip();
            let dq: DQueryable = this;
            if (pagination.currentPage !== 1)
                dq = dq.skip(offset);
            const rows = await dq.top(size).executeAsync(signal);
            // A short page means the end was reached, so total = offset + page; else run the COUNT.
            const total = rows.length < size ? offset + rows.length : await this.countAsync(signal);
            return new DEnumerableCount(rows, this.context, total);
        }
        // All: execute everything; total is the row count.
        const all = await this.executeAsync(signal);
        return new DEnumerableCount(all, this.context, all.length);
    }

    // The QueryRequest pipeline up to (but not including) pagination (Signum's AllQueryOperations
    // body). Branches on GroupResults: the group path splits filters into WHERE (simple) vs HAVING
    // (aggregate) and GROUPs BY the non-aggregate columns; the plain path filters/orders/selects.
    private buildQueryOperations(request: QueryRequest): DQueryable {
        if (request.groupResults) {
            const keys = request.columns.map(c => c.token).filter(t => !(t instanceof AggregateToken));
            const aggregates = request.aggregateTokens();
            const simpleFilters = request.filters.filter(f => !f.isAggregate());
            const aggregateFilters = request.filters.filter(f => f.isAggregate());
            return this
                .selectMany(request.multiplications())
                .where(simpleFilters)
                .groupBy(keys, aggregates)
                .where(aggregateFilters)   // HAVING
                .orderBy(request.orders);
            // No trailing select — groupBy already projected the key + aggregate columns; the
            // ResultTable reads request.columns straight off the grouped context.
        }
        return this
            .selectMany(request.multiplications())
            .where(request.filters)
            .orderBy(request.orders, request.pagination)
            .select(request.columns.map(c => c.token));
    }

    // Build the full QueryRequest pipeline (SQL side), including pagination as a query builder.
    allQueryOperations(request: QueryRequest): DQueryable {
        return this.buildQueryOperations(request).tryPaginate(request.pagination);
    }

    // Materialise a result (Signum's AllQueryOperationsAsync → DEnumerableCount): the pipeline above
    // then SQL-side pagination. `forConcat` (Signum's forConcat flag) SKIPS pagination — the caller
    // concatenates several sources first and paginates the combined result (cf. CustomersLogic's
    // Person + Company union); the returned count is just this source's materialised row count.
    async allQueryOperationsAsync(request: QueryRequest, forConcat = false, signal?: AbortSignal): Promise<DEnumerableCount> {
        const dq = this.buildQueryOperations(request);
        if (forConcat) {
            const de = await dq.toDEnumerable(signal);
            return new DEnumerableCount(de.collection, de.context, de.collection.length);
        }
        return await dq.tryPaginateAsync(request.pagination, signal);
    }
}

interface NestedNode {
    nested: CollectionNestedToken | undefined;
    tokens: QueryToken[];
    children: NestedNode[];
}

// Signum's GetPredicateExpression: the AND of the filters, or undefined when none contributes a condition.
// The context inside a collection sub-query: `token` (the collection's ToArray / Element token) is its element.
function elementContext(collection: Expression, token: QueryToken, context: BuildExpressionContext): BuildExpressionContext {
    const elemType = (collection.type as ArrayType).elementType as RuntimeType;
    const param = new ParameterExpression("_" + token.key.substring(0, 1).toLowerCase(), elemType);
    return new BuildExpressionContext(elemType, param,
        new Map([[token.fullKey(), new ExpressionBox(buildLite(param))]]), context.filters, context.orders, context.pagination);
}

function getPredicateExpression(context: BuildExpressionContext, filters: Filter[]): LambdaExpression | undefined {
    // A filter may contribute NO predicate and still belong to the request: `SmartSearch` carries the
    // query VECTOR a `Distance` token measures against, not a condition, so its expression is a
    // constant true (Signum's `Expression.IsSmartSearch() => Expression.Constant(true)`). Those are
    // dropped here rather than ANDed in — a lone constant would otherwise reach SQL as a bare
    // parameter (`WHERE $1`, and `WHERE @p1` is not even valid T-SQL). The filters themselves still
    // go onto the context, which is where the token reads them from.
    const bodies = filters.map(f => f.getExpression(context))
        .filter(e => !(e instanceof ConstantExpression && e.value === true));
    if (bodies.length === 0)
        return undefined;
    return new LambdaExpression([context.parameter], bodies.reduce((a, b) => new BinaryExpression("&&", a, b)));
}

// Signum's ApplyOrders.
function applyOrders(query: Expression, orders: Order[], context: BuildExpressionContext): Expression {
    let q = query;
    orders.forEach((o, i) => {
        const keyLambda = new LambdaExpression([context.parameter], o.token.buildExpression(context));
        const method = i === 0
            ? (o.orderType === OrderTypeKeys.Descending ? "orderByDescending" : "orderBy")
            : (o.orderType === OrderTypeKeys.Descending ? "thenByDescending" : "thenBy");
        q = new CallExpression(new PropertyExpression(q, method), [keyLambda], query.type);
    });
    return q;
}

// Signum's GetRootKeyTokens: the group keys not dominated by another key (their descendants are
// redundant — functionally determined — and are recovered per-group instead of grouped on).
function getRootKeyTokens(keyTokens: QueryToken[]): QueryToken[] {
    return keyTokens.filter(t => !keyTokens.some(t2 => t2 !== t && t2.dominates(t)));
}

// Signum's `IQueryable.ToDQueryable()` — an extension method starting the DQueryable pipeline. altea
// adds it to `Query<T>` by declaration merging + prototype augmentation (the schema/query layer must
// not depend on the DynamicQuery layer, so it can't be a plain method on Query). The query's shape is
// its element type (a full entity or a projected ModelEntity); the request's tokens navigate that row.
declare module "../query" {
    interface Query<T> {
        toDQueryable(): DQueryable;
    }
}
Query.prototype.toDQueryable = function <T>(this: Query<T>): DQueryable {
    return DQueryable.fromEntity(this.elementType, this.expression);
};

