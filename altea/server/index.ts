// Server-side extension methods on the entity model. The entity classes
// (entities/) stay server-agnostic; the methods that need the server — persisting
// a graph (`save`) or turning an entity/lite into a query (`inDB`, `retrieve`,
// `retrieveAndRemember`) — are declared and installed here, in one place.
//
// Importing this module installs the prototypes (side effect). The ported test
// suite pulls it in via MusicLoader; the type augmentations are ambient (the file
// is part of the @altea/altea program), so callers see the methods without importing.

import { BaseEntity, Entity } from '../data/entity';
import { Lite } from '../data/lite';
import type { IQuery } from '../data/iquery';
import type { Quoted } from 'quote-transformer/quoted';
import type { ExecuteSymbol, DeleteSymbol, ConstructSymbol, From } from '../data/operations';
import { Operations } from './operationLogic';
import { Saver } from './saver';
import { Transaction } from './connection/transaction';
import { retrieve } from './Database';
import { table } from './table';
import { quotedFunction, Query } from './query';
import { Enum } from "../data/enum";
import { ArrayType, ClassType, FunctionType, LiteType, LiteralType, RuntimeType, IntervalType, TemporalType } from './runtimeTypes';
import { NullableInterval } from './systemTime';
import { CallExpression, ConstantExpression, Expression, LambdaExpression, ParameterExpression, PropertyExpression } from './linq/expressions';
import { ExpressionVisitor } from './linq/visitors/ExpressionVisitor';
import './decimalFunctions'; // side effect: attaches __resultType to the Decimal.* static arithmetic methods
// Side effect: REGISTERS the SearchControl's help-popover message containers (SearchHelpMessage,
// FieldExpressionMessage, FilterFieldMessage, ColumnFieldMessage, QueryTokenHelpMessage).
//
// `msg()` containers register when their module is imported, and `localizableTypes()` reads the live
// registry — so a container only the CLIENT imports is invisible to the translation sync, which then
// rewrites the package's file without it and DELETES its translations. That is what happened to these
// five: 91 lines of German help text Signum ships never reached altea (and the same shape hid
// CacheMessage and the three Profiler containers).
//
// Imported HERE rather than from `data/dynamicQueries` because the point of the separate module is that a
// page which never opens a help popover should not carry the prose (see its header) — a server import
// costs the client bundle nothing.
import '../data/searchHelpMessages';

// Logic-layer barrel: re-exports the common server entry points alongside installing
// the entity/lite extension-method prototypes (below).
export { table, view } from './table';
export { deleteList, retrieve, retrieveList, retrieveFromListOfLite } from './Database';
export { registerCacheController, unregisterCacheController, getCacheController } from './cache';
export type { CacheController } from './cache';
// from ./schema/schemaBuilder (not the ./schema barrel) — `./schema` is ambiguous at
// runtime (a schema.ts file and a schema/ directory both exist; ESM resolves to the dir).
export { SchemaBuilder } from './schema/schemaBuilder';

declare module '../data/entity' {
    interface Entity {
        // Saves this entity and its reachable graph in one transaction, returning the
        // entity so calls chain inline (Signum's `new XEntity { … }.Execute(Save)`).
        save(): Promise<this>;
        // Re-query this single in-memory entity against the database (Signum's InDB).
        // `inDB()` yields a one-row query; `inDB(selector)` projects it to a scalar.
        inDB(): IQuery<this>;
        inDB<V>(selector: Quoted<(entity: this) => V>): V;
        // Delete this single entity from the database (Signum's Entity.Delete): a
        // one-row query (inDB) followed by a set-based delete; exactly one row must be
        // affected, otherwise the entity was already deleted / concurrently modified.
        delete(): Promise<void>;
        // Run an operation ON this entity, the way Signum spells it — `order.execute(Save)`
        // rather than `Operations.execute(order, Save)`. Same call underneath, including the
        // authorization assert; the receiver just reads first, which is what an operation is
        // about. Given a symbol, `delete` is the DELETE OPERATION (Signum's
        // `entity.Delete(symbol)`) rather than the set-based delete above — one name, told
        // apart by whether an operation was named, exactly as Signum tells them apart.
        execute(symbol: ExecuteSymbol<this>, ...args: unknown[]): Promise<this>;
        delete(symbol: DeleteSymbol<this>, ...args: unknown[]): Promise<void>;
        // Construct a DIFFERENT entity from this one (Signum's
        // `customer.ConstructFrom(OrderOperation.CreateOrderFromCustomer)`). The From<> in the
        // symbol is what ties the result type to this receiver.
        //
        // The SOURCE is its own type parameter, inferred from the receiver AND the symbol together,
        // rather than pinned to `this`. An operation declared on a base type — From<CustomerEntity>,
        // invoked on a PersonEntity — has to keep working, and From<F> is covariant in F, so pinning
        // would reject exactly that. Signum unifies the two the same way.
        constructFrom<R extends Entity, F extends Entity>(this: F, symbol: ConstructSymbol<R, From<F>>, ...args: unknown[]): Promise<R>;
        // The button-state check (Signum's `entity.CanExecute(symbol)`): null when the operation
        // is available, otherwise the reason it is not.
        canExecute(symbol: ExecuteSymbol<this> | DeleteSymbol<this>): Promise<string | null>;
        // Polymorphic combine hint over an @implementedBy reference (Signum's
        // CombineUnion / CombineCase): picks how the query provider merges the
        // implementations when a member is navigated — combineUnion() a UNION ALL
        // sub-select joined once, combineCase() a CASE over the implementation columns.
        // Query-only markers (identity in memory). The return type is `any` because
        // altea has no interface type to upcast to (unlike Signum's `IFooEntity`); the
        // navigated member (`.name`, `.lastAward`, …) is resolved by the binder against
        // the concrete implementations.
        combineUnion(): this;
        combineCase(): this;
        // The system-versioning period of this row version (Signum's SystemPeriod()) — only
        // valid inside a query over a @systemVersioned table (throws at runtime otherwise). The
        // binder lowers it to the period columns; `.min`/`.max` are translatable, and a projected
        // period materialises to a NullableInterval whose `.overlaps`/`.contains` run in memory.
        systemPeriod(): NullableInterval;
    }
}

declare module '../data/lite' {
    interface Lite<out T extends Entity> {
        // Re-query the referenced entity (Signum's Lite.InDB).
        inDB(): IQuery<T>;
        inDB<V>(selector: Quoted<(entity: T) => V>): V;
        // Retrieve the referenced entity from the database (Signum's Lite.Retrieve) — always a fetch,
        // an attached entity is ignored (see retrieveAndRemember).
        retrieve(): Promise<T>;
        // Retrieve the referenced entity and attach it to the lite (Signum's RetrieveAndRemember).
        retrieveAndRemember(): Promise<T>;
        // Delete the referenced entity (Signum's Lite.Delete) — see Entity.delete.
        delete(): Promise<void>;
    }
}

Entity.prototype.save = async function (this: Entity): Promise<Entity> {
    await Saver.save([this]);
    return this;
};

declare global {
    interface Array<T> {
        // Signum's `IEnumerable<T>.SaveList()`. Saves every entity in the array as ONE graph in one
        // transaction, which is not the same as saving them one by one: the Saver builds the dependency
        // graph over the WHOLE set and topologically orders the writes itself (breaking reference cycles
        // through its feedback-edge set), so a list whose members point at each other needs no ordering
        // from the caller — and new rows of one table are batched into a single multi-row INSERT.
        //
        // Returns the array so calls chain, as `Entity.save` returns the entity.
        saveList<E extends Entity>(this: E[]): Promise<E[]>;
    }
}

Array.prototype.saveList = async function <E extends Entity>(this: E[]): Promise<E[]> {
    await Saver.save(this);
    return this;
};

// Polymorphic combine hints (Signum's CombineUnion/CombineCase). Identity at runtime
// — the combine strategy only matters in a query, where the binder reads it off the
// call and swaps the @implementedBy reference's strategy (see QueryBinder). The
// `__resultType` is the identity resolver so the combined reference keeps the
// receiver's type through the quote transform.
const combineUnion = function (this: Entity): unknown { return this; };
const combineCase = function (this: Entity): unknown { return this; };
quotedFunction(combineUnion).__resultType = (ot: RuntimeType) => ot;
quotedFunction(combineCase).__resultType = (ot: RuntimeType) => ot;
(Entity.prototype as any).combineUnion = combineUnion;
(Entity.prototype as any).combineCase = combineCase;

// entity.systemPeriod() — query-only (Signum's SystemPeriod). At runtime it has no meaning
// (throws); in a query the binder lowers it to the versioned table's period columns. `__resultType`
// is what the quote front-end reads to type the call: an IntervalType over dateTime, so `.min`/
// `.max` resolve to a (nullable) dateTime and a projected period materialises to a NullableInterval.
const systemPeriod = function (this: Entity): NullableInterval {
    throw new Error("systemPeriod() is only valid inside a query over a @systemVersioned table.");
};
quotedFunction(systemPeriod).__resultType = () => new IntervalType(new TemporalType('dateTime'));
(Entity.prototype as any).systemPeriod = systemPeriod;

// Query-expression result types for the built-in Entity/Lite/niceName methods that appear inside
// @quoted query lambdas (Signum's method attributes). These are RuntimeType metadata — a SERVER
// (LINQ-provider) concern — so they live here, NOT in the shared entities/ modules (which must stay
// RuntimeType-free). The binder reads `__resultType` off the function to type the call.
quotedFunction(Entity.prototype.is).__resultType = () => LiteralType.boolean;
quotedFunction(Entity.prototype.toLite).__resultType = (ownerType: RuntimeType) => new LiteType(ownerType);
quotedFunction(Entity.isInstance).__resultType = () => LiteralType.boolean;
quotedFunction(Entity.isLite).__resultType = () => LiteralType.boolean;
quotedFunction(Lite.prototype.is).__resultType = () => LiteralType.boolean;
quotedFunction(Lite.prototype.isInstanceOf).__resultType = () => LiteralType.boolean;
// Enum.toName(E, value) — the member name; the binder lowers it to a CASE over E's values.
quotedFunction(Enum.toName).__resultType = () => LiteralType.string;
// `<typeExpr>.niceName()` (Signum's Type.NiceName()) has no Function.prototype method to hang metadata
// on — the runtime impl is BaseEntity's static (entities/entity) — so its result type is resolved by
// name in the front-end's wellKnownResultType (server/linq/expressions), and the binder lowers the call.

// entity.getType() (Signum's GetType) inside a @quoted lambda — e.g. the default toString's
// `this.getType().niceName()`. It lowers to `this.constructor` (the runtime-type token, which the
// binder types as ClassType(Function) and localizes via typeNiceName). __resultType matches so
// fromQuoted types the call; the expander rewrites it to the constructor access.
const getTypeSf = quotedFunction(BaseEntity.prototype.getType);
getTypeSf.__resultType = () => new ClassType(Function);
getTypeSf.__methodExpander = (instance: Expression | undefined) => new PropertyExpression(instance!, "constructor");

// Entity → query bridge (Signum's Database.InDB): a one-row query filtered to this
// entity's id. `inDB(selector)` projects and takes the single row. Used at the top
// level (executed) and — via the binder's inDB expander — inside quoted lambdas.
const entityInDB = function (this: Entity, selector?: Quoted<(e: Entity) => unknown>): unknown {
    const self = this;
    const query = table(self.constructor as any).filter(q(e => e.is(self)));
    return selector == null ? query : query.map(selector as any).single();
};
// Quote metadata so `entity.inDB(a => …)` typed inside a quoted lambda resolves the
// selector's parameter (the entity) and result type (the selector's return), the way
// the binder's inDB expander needs.
const entityInDBSf = quotedFunction(entityInDB);
entityInDBSf.__lambdaType = [(ot: RuntimeType) => [ot]];
entityInDBSf.__resultType = (ot: RuntimeType, selType?: RuntimeType) => selType instanceof FunctionType ? selType.returnType : new ArrayType(ot);
entityInDBSf.__methodExpander = expandInDB;
(Entity.prototype as any).inDB = entityInDB;

const liteInDB = function (this: Lite<Entity>, selector?: Quoted<(e: Entity) => unknown>): unknown {
    const self = this;
    const query = table(self.entityType as any).filter(q(e => e.is(self)));
    return selector == null ? query : query.map(selector as any).single();
};
const entityTypeOf = (ot: RuntimeType): RuntimeType => ot instanceof LiteType ? ot.entityType : ot;
const liteInDBSf = quotedFunction(liteInDB);
liteInDBSf.__lambdaType = [(ot: RuntimeType) => [entityTypeOf(ot)]];
liteInDBSf.__resultType = (ot: RuntimeType, selType?: RuntimeType) => selType instanceof FunctionType ? selType.returnType : new ArrayType(entityTypeOf(ot));
liteInDBSf.__methodExpander = expandInDB;
(Lite.prototype as any).inDB = liteInDB;

// Delete a single row (Signum's Entity.Delete / Lite.Delete): re-query it as a one-row
// query (inDB) and run a set-based delete over that query. Exactly one row must be
// affected — anything else means the row was already gone / concurrently changed.
// In its own transaction, as a save is: a delete hook may defer work to the commit.
async function deleteOne(query: IQuery<Entity>, target: unknown): Promise<void> {
    await Transaction.create(async () => {
        const affected = await (query as Query<Entity>).executeDelete();
        if (affected !== 1)
            throw new Error(`Delete of '${target}' affected ${affected} rows, expected 1.`);
    });
}
// One name, two jobs, told apart by whether an OPERATION was named — which is how Signum tells
// `entity.Delete()` (the row) from `entity.Delete(symbol)` (the operation) too. Without a symbol this
// is the set-based delete; with one it goes through the operation, and so through its authorization,
// its state machine and the operation log.
Entity.prototype.delete = function (this: Entity, symbol?: DeleteSymbol<Entity>, ...args: unknown[]): Promise<void> {
    return symbol == null
        ? deleteOne(this.inDB(), this)
        : Operations.delete(this, symbol, ...args);
};

// The remaining operation entry points read receiver-first for the same reason: an operation is
// something done TO an entity, so `order.execute(Save)` says what it is. Each is the Operations call
// unchanged — no second path to authorize, log or dispatch through.
Entity.prototype.execute = function (this: Entity, symbol: ExecuteSymbol<Entity>, ...args: unknown[]): Promise<Entity> {
    return Operations.execute(this, symbol, ...args);
};

// The cast is the usual prototype-install one: the DECLARATION is generic in the constructed type (R
// comes from the symbol's From<>), while the implementation can only speak in terms of Entity. Same
// shape as the combine hints below.
Entity.prototype.constructFrom = (function (this: Entity, symbol: ConstructSymbol<Entity, From<Entity>>, ...args: unknown[]): Promise<Entity> {
    return Operations.constructFrom(this, symbol, ...args);
}) as Entity["constructFrom"];

Entity.prototype.canExecute = function (this: Entity, symbol: ExecuteSymbol<Entity> | DeleteSymbol<Entity>): Promise<string | null> {
    return Operations.canExecute(this, symbol);
};
Lite.prototype.delete = function (this: Lite<Entity>): Promise<void> {
    return deleteOne(this.inDB(), this);
};

// Signum's InDbExpander (run in ExpressionSimplifier, not the binder): rewrites an
// `x.inDB(sel)` call inside a quoted lambda into a source expression, before binding.
//  - A captured constant entity/lite → `x.inDB().map(sel).single()`, where the runtime
//    `x.inDB()` builds `table(<x's concrete type>)…` — so `animal.inDB(a => a.legs)`
//    queries `table(Cat)` or `table(Dog)` per the runtime type of `animal`.
//  - A bound (non-constant) reference is a no-op re-query, so the selector applies in
//    place (`sel(entity)`), by substituting its parameter with the receiver.
function expandInDB(instance: Expression | undefined, args: readonly Expression[]): Expression {
    const selector = args.length > 0 ? args[0] : undefined;

    // Partial-eval the receiver (Signum's ExpressionEvaluator.PartialEval): a captured
    // constant entity — or `entity.toLite()` on one — resolves to a runtime value.
    const value = partialEval(instance);
    if (value instanceof Entity || value instanceof Lite) {
        // `value.inDB()` builds `table(<value's concrete type>)…` at runtime, so the
        // query targets the actual subclass (Cat vs Dog) of a polymorphic reference.
        const query = (value as any).inDB() as { expression: Expression };
        let expr: Expression = query.expression;
        if (selector instanceof LambdaExpression) {
            const bodyType = selector.body.type ?? LiteralType.null;
            expr = new CallExpression(new PropertyExpression(expr, "map", false), [selector], new ArrayType(bodyType));
            expr = new CallExpression(new PropertyExpression(expr, "single", false), [], bodyType);
        }
        return expr;
    }

    // Non-constant receiver: the re-query is a no-op — apply the selector in place.
    if (selector instanceof LambdaExpression && instance != null)
        return new ParamReplacer(selector.parameters[0], instance).visit(selector.body);
    return instance ?? new ConstantExpression(null);
}

// Evaluates an expression to a runtime value if it's a constant, or a zero-arg method
// call chain over constants (`female.toLite()`) — a scoped port of Signum's PartialEval.
function partialEval(e: Expression | undefined): unknown {
    if (e instanceof ConstantExpression)
        return e.value;
    if (e instanceof CallExpression && e.func instanceof PropertyExpression && e.args.length === 0) {
        const receiver = partialEval(e.func.object);
        const fn = receiver == null ? undefined : (receiver as Record<string, unknown>)[e.func.propertyName];
        if (typeof fn === "function")
            return (fn as (...a: unknown[]) => unknown).call(receiver);
    }
    return undefined;
}

// Substitutes a lambda parameter with an expression (beta reduction) — Signum's
// Expression.Invoke(lambda, arg) for the non-constant InDB fallback.
class ParamReplacer extends ExpressionVisitor {
    constructor(private readonly param: ParameterExpression, private readonly replacement: Expression) { super(); }
    override visitParameter(p: ParameterExpression): Expression {
        return p === this.param ? this.replacement : p;
    }
}

// Lite → entity (Signum's Lite.Retrieve / RetrieveAndRemember). `retrieve` ALWAYS fetches by (type, id)
// through the cache-aware Database.retrieve — like Signum's, it ignores an attached entity, so what it returns
// is the stored row even for a fat lite (one deserialized from a request carries the client's copy). Only
// `retrieveAndRemember` reads and writes the attached entity.
Lite.prototype.retrieve = async function (this: Lite<Entity>): Promise<Entity> {
    return await retrieve(this.entityType, this.id);
};

Lite.prototype.retrieveAndRemember = async function (this: Lite<Entity>): Promise<Entity> {
    if (this.entityOrNull != null)
        return this.entityOrNull;

    const entity = await this.retrieve();
    this.setEntity(entity);
    return entity;
};

// `retrieve`/`retrieveAndRemember` load the entity at RUNTIME (each issues its own query), so
// they have no SQL translation and must not appear inside a quoted query — a common mistake
// (using them to "dereference" a lite in a projection/filter instead of navigating `.entity`).
// A `__resultType` resolver is what the query front-end (fromQuoted) consults to type a method
// call; making it throw rejects the call at that exact point with a clear, educational message,
// while leaving the normal runtime methods above untouched (their JS bodies never read this).
const rejectRuntimeLiteMethodInQuery = (name: string) => (): never => {
    throw new Error(
        `Lite.${name}() loads the entity at runtime and has no SQL translation, so it can't be ` +
        `used inside a query. To navigate the reference within the query use '.entity' (a join); ` +
        `to load it eagerly, call ${name}() outside the query on the materialised result.`);
};
(Lite.prototype.retrieve as { __resultType?: () => never }).__resultType = rejectRuntimeLiteMethodInQuery("retrieve");
(Lite.prototype.retrieveAndRemember as { __resultType?: () => never }).__resultType = rejectRuntimeLiteMethodInQuery("retrieveAndRemember");

// Relational joins on a collection — the in-quoted-lambda analogue of Query's
// innerJoin/leftJoin/rightJoin/fullJoin (they borrow Query's lambda/result-type
// metadata by name in the expression layer). They are query-only; calling them on a
// materialised array throws for now (no in-memory implementation yet). `join` stays
// the native string concatenation (Signum's IEnumerable.ToString) on both sides.
declare global {
    interface Array<T> {
        innerJoin<K, O, R>(otherSource: O[], keySelector: (element: T) => K, otherKeySelector: (otherElement: O) => K, resultSelector: (element: T, otherElement: O) => R): R[];
        leftJoin<K, O, R>(otherSource: O[], keySelector: (element: T) => K, otherKeySelector: (otherElement: O) => K, resultSelector: (element: T, otherElement: O | null) => R): R[];
        rightJoin<K, O, R>(otherSource: O[], keySelector: (element: T) => K, otherKeySelector: (otherElement: O) => K, resultSelector: (element: T | null, otherElement: O) => R): R[];
        fullJoin<K, O, R>(otherSource: O[], keySelector: (element: T) => K, otherKeySelector: (otherElement: O) => K, resultSelector: (element: T | null, otherElement: O | null) => R): R[];
    }
}

for (const op of ["innerJoin", "leftJoin", "rightJoin", "fullJoin"] as const) {
    (Array.prototype as any)[op] = function (): never {
        throw new Error(`'${op}' is a query-only relational join (not supported on an in-memory array yet)`);
    };
}
