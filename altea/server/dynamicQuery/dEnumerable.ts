import { ObjectType, type RuntimeType } from "../runtimeTypes";
import {
    Expression, ParameterExpression, PropertyExpression, ConstantExpression, BinaryExpression,
    CallExpression, ObjectExpression, ConditionalExpression, UnaryExpression, CastExpression,
    LambdaExpression, evalBinaryOp, evalUnaryOp,
} from "../linq/expressions";
import { BuildExpressionContext, ExpressionBox } from "./tokenExpressions";
import type { QueryToken, CollectionNestedToken } from "../../data/dynamicQuery/tokens";
import { Filter, Order, Column, OrderTypeKeys, Pagination } from "./requests";
import { ResultColumn, ResultTable } from "./resultTable";

// Port of Signum's `DEnumerable<T>` / `DEnumerableCount<T>` (DynamicQuery/DQueryable.cs): the
// IN-MEMORY arm of the query pipeline. Where `DQueryable` composes a SQL query, `DEnumerable` holds
// already-materialised rows + the same BuildExpressionContext, so operations run in memory over the
// projected tuples. This is what an app uses to COMBINE sources (Southwind CustomersLogic:
// `(await persons).Concat(await companies).OrderBy(request.Orders).TryPaginate(request.Pagination)`).
//
// Signum compiles each token expression with Expression.Compile(); altea evaluates the (simple,
// post-select) tuple-accessor expressions with the small interpreter below — no codegen needed
// because after `select` every column token resolves to `tuple.cI`.
export class DEnumerable {
    constructor(
        public readonly collection: unknown[],
        public readonly context: BuildExpressionContext,
    ) { }

    /**
     * Port of Signum's `ToDEnumerable(queryDescription)` — wrap rows that came from OUTSIDE the database
     * (a REST call, a directory, a file) so the whole query pipeline still applies to them. The seeding
     * is `DQueryable.fromEntity`'s: the row IS the shape, so the entity-root token (keyed "") maps to it
     * and every navigation builds off that.
     *
     * A manual query whose source is not SQL (e.g. Microsoft Graph in @altea/altea-auth-azuread) starts
     * here and then runs `.where(...).orderBy(...).select(...)` in memory, exactly as Signum does.
     */
    static fromEntity(elementType: RuntimeType, rows: unknown[]): DEnumerable {
        const pe = new ParameterExpression("e", elementType);
        const replacements = new Map<string, ExpressionBox>([["", new ExpressionBox(pe)]]);
        return new DEnumerable(rows, new BuildExpressionContext(elementType, pe, replacements));
    }

    where(filters: Filter[]): DEnumerable {
        if (filters.length === 0)
            return this;
        const simpleFilters = filters.filter(f => f.getDeepestNestedToken() == undefined);
        const predicate = (row: unknown) => simpleFilters.every(f => truthy(evalRow(f.getExpression(this.context), this.context.parameter, row)));
        return new DEnumerable(this.collection.filter(predicate), this.context.andFilters(filters));
    }

    orderBy(allOrders: Order[]): DEnumerable {
        if (allOrders.length === 0)
            return this;
        const orders = allOrders.filter(o => o.token.hasNested() == undefined);
        const nestedOrders = allOrders.filter(o => o.token.hasNested() != undefined);
        const sorted = sortRows(this.collection, orders, this.context);
        if (nestedOrders.length === 0)
            return new DEnumerable(sorted, this.context);

        const byNested = new Map<string, Order[]>();
        for (const o of nestedOrders) {
            const key = o.token.hasNested()!.fullKey();
            byNested.set(key, [...(byNested.get(key) ?? []), o]);
        }
        return new DEnumerable(sorted.map(row => orderNestedLists(row, this.context, byNested)), this.context);
    }

    // In-memory Select (Signum's SelectTupleConstructor): project each row into a { c0, c1, … } tuple
    // and return a context resolving each token to its slot.
    select(columns: (QueryToken | Column)[]): DEnumerable {
        const tokens = columns.map(c => c instanceof Column ? c.token : c);
        const rows = this.collection.map(row => {
            const t: Record<string, unknown> = {};
            tokens.forEach((tok, i) => { t["c" + i] = evalRow(tok.buildExpression(this.context), this.context.parameter, row); });
            return t;
        });
        const tupleParam = new ParameterExpression("_s", new ObjectType(Object.fromEntries(tokens.map((t, i) => ["c" + i, t.type]))));
        const replacements = new Map(tokens.map((t, i) => [t.fullKey(), new ExpressionBox(new PropertyExpression(tupleParam, "c" + i))]));
        return new DEnumerable(rows, new BuildExpressionContext(tupleParam.type, tupleParam, replacements, this.context.filters));
    }

    // Signum's Concat: append another already-materialised result of the same shape.
    concat(other: DEnumerable): DEnumerable {
        return new DEnumerable([...this.collection, ...other.collection], this.context);
    }

    withCount(totalElements: number | undefined): DEnumerableCount {
        return new DEnumerableCount(this.collection, this.context, totalElements);
    }

    // Signum's DEnumerable.TryPaginate → a DEnumerableCount (page of rows + total).
    tryPaginate(pagination: Pagination): DEnumerableCount {
        if (pagination instanceof Pagination.Firsts)
            return new DEnumerableCount(this.collection.slice(0, pagination.topElements), this.context, undefined);
        if (pagination instanceof Pagination.Paginate) {
            const page = this.collection.slice(pagination.skip(), pagination.skip() + pagination.elementsPerPage);
            const total = (this.collection.length < pagination.elementsPerPage && pagination.currentPage === 1)
                ? this.collection.length : this.collection.length;
            return new DEnumerableCount(page, this.context, total);
        }
        return new DEnumerableCount(this.collection, this.context, this.collection.length); // All
    }

    // Materialise a ResultTable: one ResultColumn per token, values evaluated per row.
    toResultTable(columns: (QueryToken | Column)[], pagination: Pagination = new Pagination.All(), totalElements?: number): ResultTable {
        // The columns under a Nested token live in that token's nested ResultTable.
        const tokens = columns.map(c => c instanceof Column ? c.token : c).filter(t => t.hasNested() == undefined);
        const resultColumns = tokens.map(tok => {
            const values = this.collection.map(row => evalRow(tok.buildExpression(this.context), this.context.parameter, row));
            return new ResultColumn(tok, values);
        });
        const nestedColumns = getSubQueryColumns(this.collection, this.context, pagination);
        return new ResultTable([...resultColumns, ...nestedColumns], totalElements ?? this.collection.length, pagination);
    }
}

function sortRows(collection: unknown[], orders: Order[], context: BuildExpressionContext): unknown[] {
    if (orders.length === 0)
        return collection;
    const keyed = collection.map(row => ({
        row,
        keys: orders.map(o => evalRow(o.token.buildExpression(context), context.parameter, row)),
    }));
    keyed.sort((a, b) => {
        for (let i = 0; i < orders.length; i++) {
            const c = compare(a.keys[i], b.keys[i]);
            if (c !== 0)
                return orders[i].orderType === OrderTypeKeys.Descending ? -c : c;
        }
        return 0;
    });
    return keyed.map(k => k.row);
}

// Signum's GetSelector: the same row with each nested list sorted by the orders over its Nested token.
function orderNestedLists(row: unknown, context: BuildExpressionContext, orders: Map<string, Order[]>): unknown {
    const result: Record<string, unknown> = { ...(row as Record<string, unknown>) };
    for (const [key, box] of context.replacements) {
        const sub = box.subQueryContext;
        if (sub == undefined || !(box.rawExpression instanceof PropertyExpression))
            continue;

        let list = (evalRow(box.rawExpression, context.parameter, row) ?? []) as unknown[];
        if ([...sub.replacements.values()].some(b => b.subQueryContext != undefined))
            list = list.map(r => orderNestedLists(r, sub, orders));

        const myOrders = orders.get(key);
        if (myOrders != undefined)
            list = sortRows(list, myOrders, sub);

        result[box.rawExpression.propertyName] = list;
    }
    return result;
}

// Signum's GetSubQueryColumns / ToResultTableSubQuery: one column per Nested token, holding a ResultTable
// per row.
function getSubQueryColumns(collection: unknown[], context: BuildExpressionContext, pagination: Pagination): ResultColumn[] {
    const result: ResultColumn[] = [];
    for (const box of context.replacements.values()) {
        const sub = box.subQueryContext;
        if (sub == undefined)
            continue;

        const values = collection.map(row =>
            toResultTableSubQuery((evalRow(box.getExpression(), context.parameter, row) ?? []) as unknown[], sub, pagination));
        result.push(new ResultColumn(box.token as CollectionNestedToken, values));
    }
    return result;
}

function toResultTableSubQuery(collection: unknown[], context: BuildExpressionContext, pagination: Pagination): ResultTable {
    const resultColumns = [...context.replacements.values()]
        .filter(box => box.subQueryContext == undefined)
        .map(box => new ResultColumn(box.token!, collection.map(row => evalRow(box.getExpression(), context.parameter, row))));

    return new ResultTable([...resultColumns, ...getSubQueryColumns(collection, context, pagination)], undefined, pagination);
}

export class DEnumerableCount extends DEnumerable {
    constructor(collection: unknown[], context: BuildExpressionContext, public readonly totalElements: number | undefined) {
        super(collection, context);
    }
    override concat(other: DEnumerable): DEnumerableCount {
        const otherTotal = other instanceof DEnumerableCount ? other.totalElements : undefined;
        const total = this.totalElements != undefined && otherTotal != undefined ? this.totalElements + otherTotal : undefined;
        return new DEnumerableCount([...this.collection, ...other.collection], this.context, total);
    }
    override toResultTable(columns: (QueryToken | Column)[], pagination: Pagination = new Pagination.All()): ResultTable {
        return super.toResultTable(columns, pagination, this.totalElements);
    }
}

// ---- Minimal in-memory expression interpreter ----------------------------------------------
// Handles the expression shapes tokens produce: parameter, member access, constants, binary/unary
// ops, conditionals, casts, object literals, and method calls. A lambda argument (e.g. the predicate
// of `.some`/`.every`) becomes a real JS closure that EXTENDS the environment — so a quantifier's
// element parameter and the outer row are both in scope, letting a FilterGroup any/all correlate
// element conditions with outer conditions in memory (`a.songs.some(s => s.name=='X' && a.year==20)`).
type Env = Map<ParameterExpression, unknown>;

export function evalExpr(expr: Expression, env: Env): unknown {
    if (expr instanceof ParameterExpression)
        return env.get(expr);
    if (expr instanceof ConstantExpression)
        return expr.value;
    if (expr instanceof CastExpression)
        return evalExpr(expr.expression, env);
    if (expr instanceof PropertyExpression) {
        const obj = evalExpr(expr.object, env);
        return obj == null ? undefined : (obj as Record<string, unknown>)[expr.propertyName];
    }
    if (expr instanceof UnaryExpression)
        return evalUnaryOp(expr.kind, evalExpr(expr.expression, env));
    if (expr instanceof BinaryExpression) {
        const l = evalExpr(expr.left, env);
        if (expr.kind === "&&") return truthy(l) ? evalExpr(expr.right, env) : l;
        if (expr.kind === "||") return truthy(l) ? l : evalExpr(expr.right, env);
        if (expr.kind === "??") return l != null ? l : evalExpr(expr.right, env);
        return evalBinaryOp(expr.kind, l, evalExpr(expr.right, env));
    }
    if (expr instanceof ConditionalExpression)
        return truthy(evalExpr(expr.condition, env)) ? evalExpr(expr.whenTrue, env) : evalExpr(expr.whenFalse, env);
    if (expr instanceof ObjectExpression) {
        const o: Record<string, unknown> = {};
        for (const [k, e] of Object.entries(expr.properties))
            o[k] = evalExpr(e, env);
        return o;
    }
    if (expr instanceof LambdaExpression)
        return makeClosure(expr, env);
    // A call on a CAPTURED FUNCTION rather than on a receiver — `Number(x)` (the binder's float cast,
    // which the Step tokens emit), `toInt(x)`, a branded SQL helper. In memory the captured function IS
    // the implementation, so applying it is both the simplest and the right answer.
    if (expr instanceof CallExpression && expr.func instanceof ConstantExpression && typeof expr.func.value === "function") {
        const args = expr.args.map(a => a instanceof LambdaExpression ? makeClosure(a, env) : evalExpr(a, env));
        return (expr.func.value as (...a: unknown[]) => unknown)(...args);
    }
    if (expr instanceof CallExpression && expr.func instanceof PropertyExpression) {
        const target = evalExpr(expr.func.object, env);
        // A lambda argument (`.some(p => …)`) becomes a closure over the current env; other args
        // evaluate normally.
        const args = expr.args.map(a => a instanceof LambdaExpression ? makeClosure(a, env) : evalExpr(a, env));
        const fn = (target as Record<string, unknown>)?.[expr.func.propertyName];
        if (typeof fn === "function")
            return (fn as (...a: unknown[]) => unknown).apply(target, args);
        return undefined;
    }
    throw new Error(`evalExpr: unsupported expression ${expr.constructor.name}`);
}

// A lambda → a JS function that binds its parameters into a child environment and evaluates the body
// (so `array.some(closure)` / `.every(closure)` run natively with the element bound).
function makeClosure(lambda: LambdaExpression, env: Env): (...vals: unknown[]) => unknown {
    return (...vals: unknown[]) => {
        const child: Env = new Map(env);
        lambda.parameters.forEach((p, i) => child.set(p, vals[i]));
        return evalExpr(lambda.body, child);
    };
}

// Evaluate an expression against a single-row context (the common case).
function evalRow(expr: Expression, param: ParameterExpression, row: unknown): unknown {
    return evalExpr(expr, new Map([[param, row]]));
}

function truthy(v: unknown): boolean { return !!v; }

function compare(a: unknown, b: unknown): number {
    if (a == null && b == null) return 0;
    if (a == null) return -1;
    if (b == null) return 1;
    if (a < (b as any)) return -1;
    if (a > (b as any)) return 1;
    return 0;
}
