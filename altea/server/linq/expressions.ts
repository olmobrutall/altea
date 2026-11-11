import type { ExLambda, OpBinary, OpUnary, Quoted, QuotedEx, ExParam, ExBinary, ExCall, ExConstant, ExProperty } from 'quote-transformer/quoted';
import { ArrayType, FunctionType as FunctionType, LiteralType, ClassType, LiteType, ObjectType, TemporalType, TsVectorType, TsQueryType, IntervalType, EnumType, RuntimeType } from "../runtimeTypes";
import { Temporal, Decimal } from "../../data/basics";
import { resolveType, enumNameOf } from "../../data/registration";
import { tryGetTypeInfo, type FieldInfo } from "../../data/reflection";
import { Lite } from "../../data/lite";
import { Entity, View, ModelEntity } from "../../data/entity";
import { getLambdaTypeResolvers, getResultTypeResolver, type LambdaTypeResolver, OrderedQuery, Query, type ResultTypeResolver } from "../query";
import type { QuotedFunction } from "../runtimeTypes";
import type { ExpressionVisitor } from "./visitors/ExpressionVisitor";
import { isQueryReadablePromise, isStablePromise, refuseUntypedCache, refuseUnstablePromise, stableRuntimeType } from "../stablePromise";
import type { ViewType } from "../../data/entity";

// ---- constant folding (used by fromQuoted) --------------------------------------------------
// fromQuoted folds parameter-free subtrees to constants BOTTOM-UP, in the same single pass that
// builds the Expression tree (a port of the constant part of Signum's PartialEval). A node
// folds when its already-built children are ConstantExpressions — so there's no separate
// param-free scan. Short-circuit operators build the controlling operand first and skip the
// dead branch, so an unreachable, un-typeable branch (Throw<T>(), a null-guarded `.name`) is
// never built.

// A value that must NOT be frozen to a constant: a query source (table/view), a set-returning /
// scalar SQL marker (@sqlMethod), or a Query — all must stay translatable to SQL rather than run
// at query-build time. (Scalar functions exposed as static-class methods, e.g. PostgresFunctions,
// are reached via the class receiver, not by branding the value here.)
//
// A `Temporal.X.from({…})` construction is NOT marked here: with all-constant components it folds
// to a date value (a param) — the natural, correct behaviour, and a constant ORDER BY over it is a
// genuine no-op that's dropped; with a NON-constant component (e.g. a column) it can't fold, so it
// survives to the QueryBinder → a SQL date-part function (MAKE_DATE, Signum's VisitNew). Likewise
// `Temporal.Now.*` folds to a client value (Signum partial-evaluates Clock.Now; it does not emit
// GETDATE()).
function isQueryMarker(v: unknown): boolean {
    if (v instanceof Query)
        return true;
    if (typeof v !== "function")
        return false;
    const f = v as { __isQuerySource?: unknown; __sqlMethod?: unknown; __avoidEager?: unknown };
    // __avoidEager (Signum's [AvoidEagerEvaluation]): a query-only method with a real receiver
    // (e.g. `"hello".toTsQuery()`) that must NOT be constant-folded by executing its (throwing)
    // body — but is NOT a static [SqlMethod] (whose receiver is a captured class, not an argument).
    // Unlike __sqlMethod it does not name a SQL function; the nominator lowers the residual call.
    return f.__isQuerySource === true || f.__sqlMethod != null || f.__avoidEager === true;
}

// The three Temporal classes whose static `compare` is a stand-in for a relational operator.
const temporalCompareOwners = new Set<unknown>([
    Temporal.PlainDateTime.compare, Temporal.PlainDate.compare, Temporal.PlainTime.compare,
    Temporal.Duration.compare,
]);

// Matches `Temporal.X.compare(a, b) <op> 0` (either way round) and answers the AST of the equivalent
// `a <op> b`, or null when the shape does not match. Only ORDER comparisons and equality are meaningful
// against 0, which is every operator the switch above routes here.
function temporalCompareArgs(e: QuotedEx): [QuotedEx, QuotedEx] | null {
    if (e[0] !== "()" && e[0] !== "?.()")
        return null;

    const call = e as ExCall;
    if (call[2].length !== 2)
        return null;

    // The callee is a property CHAIN off the imported `Temporal` namespace constant — the transformer
    // folds the namespace object to `["c", …]` but keeps each member access
    // (`Temporal.PlainDateTime.compare` → `[".", [".", ["c", ns], "PlainDateTime"], "compare"]`).
    const fn = tryConstantValue(call[1]);

    return fn != null && temporalCompareOwners.has(fn) ? [call[2][0], call[2][1]] : null;
}

/** A constant, or a chain of member accesses rooted at one → its value. Anything else → undefined. */
function tryConstantValue(e: QuotedEx): unknown {
    if (e[0] === "c")
        return (e as ExConstant)[1];

    if (e[0] === "." || e[0] === "?.") {
        const owner = tryConstantValue((e as ExProperty)[1]);
        return owner == null ? undefined : (owner as Record<string, unknown>)[(e as ExProperty)[2]];
    }

    return undefined;
}

function isZero(e: QuotedEx): boolean {
    return e[0] === "c" && (e as ExConstant)[1] === 0;
}

const mirroredOp: Record<string, OpBinary> = {
    "<": ">", "<=": ">=", ">": "<", ">=": "<=",
    "==": "==", "!=": "!=", "===": "===", "!==": "!==",
};

export function evalUnaryOp(op: OpUnary, a: any): unknown {
    switch (op) {
        case "!": return !a;
        case "~": return ~a;
        case "+u": return +a;
        case "-u": return -a;
    }
}

export function evalBinaryOp(op: OpBinary, a: any, b: any): unknown {
    switch (op) {
        case "==": return a == b;
        case "===": return a === b;
        case "!=": return a != b;
        case "!==": return a !== b;
        case "<": return a < b;
        case "<=": return a <= b;
        case ">": return a > b;
        case ">=": return a >= b;
        case "+": return a + b;
        case "-": return a - b;
        case "*": return a * b;
        case "/": return a / b;
        case "%": return a % b;
        case "**": return a ** b;
        case "<<": return a << b;
        case ">>": return a >> b;
        case ">>>": return a >>> b;
        case "&": return a & b;
        case "|": return a | b;
        case "^": return a ^ b;
        case "instanceof": return a instanceof (b as Function);
        default: throw new Error("evalBinaryOp: unsupported operator " + op);
    }
}

// Fold `obj.name` when `obj` is a constant and the value is plain — a function (method group
// like `ids.contains`) or a Query is left as a PropertyExpression so the binder can dispatch /
// translate it. `?.` on a null constant folds to undefined.
function foldOrProperty(obj: Expression, name: string, optional: boolean): Expression {
    if (obj instanceof ConstantExpression) {
        // `.$v` over a folded value. Three cases, and none of them reads `$v` off the object — that
        // accessor always throws, which is what keeps `.$v` from ever being evaluated in memory:
        //  • not a promise → the IDENTITY. `Promise.resolve(x)` folds to `x` (it is `.$v` dual), so the
        //    `.$v` that follows meets a plain value and must pass it through;
        //  • a STABLE promise → a placeholder typed by the declared runtimeType, which the BINDER resolves
        //    to the loaded value (or asks its region to load);
        //  • any other promise → refused: a one-off promise is a different object on every conversion, so
        //    no amount of awaiting could ever fold it.
        if (name === "$v" && obj.value instanceof Promise) {
            if (!isStablePromise(obj.value))
                refuseUnstablePromise();
            if (!isQueryReadablePromise(obj.value))
                refuseUntypedCache();
            return new PropertyExpression(obj, name, optional);
        }
        if (obj.value == null) {
            if (optional)
                return new ConstantExpression(undefined);
        } else {
            const v = (obj.value as Record<string, unknown>)[name];
            if (typeof v !== "function" && !(v instanceof Query))
                return new ConstantExpression(v, enumMemberType(obj.value, v));
        }
    }
    return new PropertyExpression(obj, name, optional);
}

// `SomeEnum.Member` inside a @quoted body: the fold above reads the member off the enum object and gets
// its ORDINAL, so without this the constant types as a plain number and the enum is lost for good —
// `@quoted currentState(): AlertCurrentState { … ? AlertCurrentState.Attended : … }` typed as `number`,
// which is what the whole expression then becomes (ConditionalExpression takes its branch's type). A
// registered expression over it is a NUMBER token: rendered as 0/1/2, filtered by typing a digit, no
// dropdown — the enum-ness is only recoverable from the enum OBJECT, which is right here.
//
// Only a REGISTERED enum answers (the registry is keyed by object identity, so nothing else matches) and
// only for a NUMERIC member — an enum's reverse map (`AlertCurrentState[0] === "Attended"`) is a string
// and stays one. `EnumType` is the same type a FieldEnum column binds to, so everything downstream —
// `toTypeReference`, the nominator's value→name CASE, the client's enum token — already handles it.
// The `null` LITERAL, by its type NAME rather than by identity with the `LiteralType.null` singleton —
// the same test `ExpressionContainer.register` uses when it detects an expression that resolved to null.
function isNullLiteral(type: RuntimeType | undefined): boolean {
    return type instanceof LiteralType && type.typeName === "null";
}

function enumMemberType(owner: object, value: unknown): RuntimeType | undefined {
    if (typeof value !== "number")
        return undefined;
    const enumName = enumNameOf(owner);
    return enumName == undefined ? undefined : new EnumType(owner, enumName);
}

// The compile-time value of a constant expression or a constant *path* (`Ns.Member.…`, e.g.
// `Temporal.PlainDate`). A method group like `ids.contains` is NOT folded to a constant (see
// foldOrProperty), so its receiver arrives as a PropertyExpression; this recovers the receiver's
// value so a fully-constant call on it can still fold. Bounded by the path depth. Returns null
// for anything that isn't a constant path (e.g. rooted at a query parameter).
function constValueOf(exp: Expression): { value: unknown } | null {
    if (exp instanceof ConstantExpression)
        return { value: exp.value };
    if (exp instanceof PropertyExpression && !exp.isOptionalChaining) {
        // `$v` is the one member that must never be READ: the accessor throws by design, and the value it
        // stands for is not known until the binder folds it. A call on a `.$v` receiver therefore stays
        // structural here and is folded, if at all, once the binder has substituted the constant.
        if (exp.propertyName === "$v")
            return null;
        const o = constValueOf(exp.object);
        if (o != null && o.value != null)
            return { value: (o.value as Record<string, unknown>)[exp.propertyName] };
    }
    return null;
}

// Fold a call with all-constant receiver/callee + args to a constant value. Returns null when
// it must stay structural: a non-constant/absent receiver, a query source/marker, or a result
// that is a Query (e.g. `x.inDB()` must reach its @methodExpander). Only called when there are
// no lambda args (a lambda is never constant).
function tryFoldCall(fun: Expression, argVals: unknown[], optional: boolean): Expression | null {
    if (fun instanceof PropertyExpression) {
        const recvC = constValueOf(fun.object);
        if (recvC == null)
            return null;
        const recv = recvC.value as Record<string, unknown> | null;
        if (recv == null)
            return optional ? new ConstantExpression(undefined) : null;
        const fn = recv[fun.propertyName];
        if (typeof fn !== "function" || isQueryMarker(fn))
            return null;
        const result = (fn as (...a: unknown[]) => unknown).apply(recv, argVals);
        return result instanceof Query ? null : new ConstantExpression(result);
    }
    if (fun instanceof ConstantExpression && typeof fun.value === "function" && !isQueryMarker(fun.value)) {
        const result = (fun.value as (...a: unknown[]) => unknown)(...argVals);
        return result instanceof Query ? null : new ConstantExpression(result);
    }
    return null;
}

// Resolves the static type of `owner.propertyName` from the entity metadata, so
// PropertyExpression carries a real type (collection field → ArrayType, reference
// → ClassType, value → LiteralType). This feeds both the flatMap array-guard and
// the method-call dispatch in fromQuoted (which keys off ArrayType/ClassType).
// Unknown owners/fields (temporal types, enums, unreflected types) stay null.
// A constructor that can be materialised inside a query projection via `Ctor.create({ … })`: a View
// subclass (table-valued-function / catalog view rows) or a ModelEntity subclass (a DynamicQuery
// Type-2 projection shape, e.g. `table(User).map(u => UserRowModel.create({ entity: u, … }))`).
function isProjectableCtorValue(value: unknown): value is Function {
    if (typeof value !== "function")
        return false;
    const proto = (value as Function).prototype;
    return value === View || proto instanceof View || value === ModelEntity || proto instanceof ModelEntity;
}

/**
 * The declared type of a dotted member PATH ("email", "address.city") off `ownerType` — the same walk a
 * chain of property reads makes, done in one go for a caller that holds the path as a string rather than
 * as an expression tree (see `thenTyped`).
 */
export function resolveMemberPathType(ownerType: RuntimeType, memberPath: string): RuntimeType {
    let type = ownerType;
    for (const step of memberPath.split("."))
        type = resolveMemberType(type, step);
    return type;
}

function resolveMemberType(ownerType: RuntimeType, propertyName: string): RuntimeType {
    // `x.constructor` (GetType) / `lite.entityType` (Lite.EntityType) → a runtime-type token,
    // typed as ClassType(Function): `=== SomeClass` type-checks (both sides are constructors) and
    // `.toTypeEntity()`/`.niceName()` dispatch via the Function-prototype methods (TypeLogic /
    // localization). The binder lowers the token itself through getEntityType.
    if (propertyName === "constructor" && (ownerType instanceof ClassType || ownerType instanceof LiteType))
        return new ClassType(Function);
    if (propertyName === "entityType" && ownerType instanceof LiteType)
        return new ClassType(Function);

    // Navigating through a Lite<T>: `.entity`/`.entityOrNull` yield the wrapped
    // entity (so `lite.entity.field` types correctly); other members stay null.
    if (ownerType instanceof LiteType)
        return propertyName === "entity" || propertyName === "entityOrNull" ? ownerType.entityType : LiteralType.null;

    // `promise.$v` is the Promise<T>→T compile-time cast (SQL has no async). It carries no
    // SQL meaning, so at the expression level it is a pure identity: the type of `x.$v` is
    // the type of `x`. (The AST never carries a PromiseType — query terminals are typed as
    // their unwrapped value.)
    if (propertyName === "$v")
        return ownerType;

    // An anonymous result (e.g. a grouping `{ key, elements }`): the member type is
    // the declared property type, so `g.elements` types as the element array and
    // `g.elements.sum()` dispatches via the Array (OrderedQuery) prototype.
    if (ownerType instanceof ObjectType)
        return ownerType.bindings[propertyName] ?? LiteralType.null;

    // A systemPeriod() interval: `.min`/`.max` are the (nullable) period bounds. `.overlaps`/
    // `.contains` are in-memory methods on the materialised NullableInterval (typed by the .d.ts,
    // not translated), so they stay null here.
    if (ownerType instanceof IntervalType)
        return propertyName === "min" || propertyName === "max" ? ownerType.boundType : LiteralType.null;

    // Date/time part properties (`.year`, `.dayOfWeek`, `.hour`, …) → number; `.date`
    // → a date. (Methods like `.quarter()` are typed via wellKnownResultTypes.)
    if (ownerType instanceof TemporalType) {
        switch (propertyName) {
            case "year": case "month": case "day": case "hour": case "minute":
            case "second": case "millisecond": case "dayOfYear": case "dayOfWeek":
            case "dayNumber":
            // Temporal.Duration's own components are PLURAL, and they are a different question from the
            // `total…` measure beside them: `PT36H` has `.days` 1 and 1.5 total days.
            case "days": case "hours": case "minutes": case "seconds": case "milliseconds":
                return LiteralType.number;
            case "date":
                return new TemporalType("date");
            default:
                return LiteralType.null;
        }
    }

    if (!(ownerType instanceof ClassType))
        return LiteralType.null;
    const fi = tryGetTypeInfo(ownerType.constructorFunction)?.fields[propertyName];
    if (fi == null)
        return LiteralType.null;

    // Container flags compose as `Lite<T>[]` (lite inside the array).
    let t = baseTypeOfFieldInfo(fi);
    if (fi.lite)
        t = new LiteType(t);
    if (fi.array)
        t = new ArrayType(t);
    return t;
}

// Exported so altea-cache can derive the SAME per-column value conversion the projector applies
// (see translatorBuilder.visitColumn) when it reads raw rows into its in-memory row store.
export function baseTypeOfFieldInfo(fi: FieldInfo): RuntimeType {
    // An enum field is the EnumType the binder gives its column (QueryBinder.bindField), so an expression
    // ending in one — a registered `previousState()` — has a real result type instead of null.
    if (fi.isEnum) {
        const enumObj = fi.getEnum();
        return enumObj != null ? new EnumType(enumObj, fi.getTypeName() ?? '') : LiteralType.null;
    }
    switch (fi.typeName) {
        case "Number": return LiteralType.number;
        // A `Decimal` (decimal.js) field is a scalar decimal column (Signum's decimal). Name-only in
        // reflection — the transformer keeps "Decimal" a value typeName with no `type: () => Decimal`
        // thunk (VALUE_TYPE_NAMES) — so it resolves here by name, not via getFunction().
        case "Decimal": return LiteralType.decimal;
        case "BigInt": return LiteralType.bigint;
        case "String": return LiteralType.string;
        case "Boolean": return LiteralType.boolean;
        case "PlainDateTime": return new TemporalType("dateTime");
        case "PlainDate": return new TemporalType("date");
        case "PlainTime": return new TemporalType("time");
        case "Duration": return new TemporalType("duration");
    }
    const ctor = fi.getFunction();
    if (ctor != null)
        return new ClassType(ctor);
    // A polymorphic reference declared with an interface type (e.g. `author:
    // IAuthorEntity`) has no runtime constructor, but it is still an entity reference:
    // type it as Entity so member/method dispatch works (the binder resolves the
    // concrete implementations). Non-reference unresolved types stay null.
    if (fi.implementations != null)
        return new ClassType(Entity);
    return LiteralType.null;
}

// One output column of a table-valued function's IView row type (Signum's `IQueryable<IntValue>`
// element). `property` is the field name the projector exposes (`m.minValue`); `column` is the raw
// SQL column name (verbatim, matching ViewBuilder's "column name = field name" convention); `type`
// is its expression type. Used by QueryBinder.bindTableValuedFunction to build the row projector
// from the view's reflection metadata instead of hard-coded column strings.
export interface ViewColumn {
    readonly property: string;
    readonly column: string;
    readonly type: RuntimeType;
}

// Reflects a table-valued function's IView row type into its output columns. The view is a plain
// `@reflect class … extends View` (Signum's `IntValue : IView`); it is never built into a Table —
// only its fields describe the function's result shape.
export function viewColumns(viewCtor: ViewType<View>): ViewColumn[] {
    const typeInfo = tryGetTypeInfo(viewCtor);
    if (typeInfo == null)
        throw new Error(`Table-valued function view '${viewCtor.name}' has no reflection metadata. Decorate it with @reflect.`);
    return Object.values(typeInfo.fields)
        .filter(fi => !fi.notMapped)
        .map(fi => ({ property: fi.name, column: fi.name, type: baseTypeOfFieldInfo(fi) }));
}

// ---- well-known built-in functions ------------------------------------------
// Result types of built-in functions the binder lowers to SQL but which carry no
// @resultType decorator: native String/Math methods plus the String/Array helpers
// from globals.ts. Keyed "<namespace>.<method>", where the namespace names the
// receiver — mirroring Signum's DbExpressionNominator, which switches on
// `DeclaringType.TypeName() + "." + MethodName` ("string.IndexOf", "Math.Sin").
// To type a new built-in inside quoted lambdas, add an entry here; the binder
// (bindMethodCall) still owns its actual SQL translation.
const wellKnownResultTypes: Readonly<Record<string, RuntimeType>> = {
    "string.includes": LiteralType.boolean,
    "string.startsWith": LiteralType.boolean,
    "string.endsWith": LiteralType.boolean,
    "string.like": LiteralType.boolean,
    "string.indexOf": LiteralType.number,
    "string.toLowerCase": LiteralType.string,
    "string.toUpperCase": LiteralType.string,
    "string.trimStart": LiteralType.string,
    "string.trimEnd": LiteralType.string,
    "string.trim": LiteralType.string,
    "string.substring": LiteralType.string,
    "string.start": LiteralType.string,
    "string.end": LiteralType.string,
    "string.reverse": LiteralType.string,
    "string.replicate": LiteralType.string,
    "string.replaceAll": LiteralType.string,
    "string.etc": LiteralType.string,
    // StringExtensions.Before/After/BeforeLast/AfterLast + the Try* variants — the
    // substring before/after the first/last occurrence of a separator (NULL if absent).
    "string.before": LiteralType.string,
    "string.after": LiteralType.string,
    "string.beforeLast": LiteralType.string,
    "string.afterLast": LiteralType.string,
    "string.tryBefore": LiteralType.string,
    "string.tryAfter": LiteralType.string,
    "string.tryBeforeLast": LiteralType.string,
    "string.tryAfterLast": LiteralType.string,

    "Array.contains": LiteralType.boolean,

    // Postgres full-text builders / operators (query-only). `string.toTs*` build a tsvector/tsquery;
    // `tsvector.matches` is the `@@` predicate; `tsvector.rank`/`rankCoverDensity` are ts_rank[_cd];
    // `tsquery.and`/`or` combine tsqueries. `entity.getTsVectorColumn` is special-cased below.
    "string.toTsVector": new TsVectorType(),
    "string.toTsQuery": new TsQueryType(),
    "string.toTsQuery_Plain": new TsQueryType(),
    "string.toTsQuery_Phrase": new TsQueryType(),
    "string.toTsQuery_WebSearch": new TsQueryType(),
    "tsvector.matches": LiteralType.boolean,
    "tsvector.rank": LiteralType.number,
    "tsvector.rankCoverDensity": LiteralType.number,
    "tsquery.and": new TsQueryType(),
    "tsquery.or": new TsQueryType(),

    // Date/time methods (the rest are properties, typed by resolveMemberType). The
    // nominator lowers these to SQL (date_trunc / DATEADD-DATEDIFF / CAST / age).
    "dateTime.quarter": LiteralType.number,
    "date.quarter": LiteralType.number,
    "dateTime.weekNumber": LiteralType.number,
    "date.weekNumber": LiteralType.number,
    // The culture's short date (Signum's ToShortDateString) → FORMAT / to_char.
    "dateTime.toShortDateString": LiteralType.string,
    "date.toShortDateString": LiteralType.string,
    // Truncation / "start of" → keeps the receiver's temporal kind.
    "dateTime.yearStart": new TemporalType("dateTime"),
    "dateTime.quarterStart": new TemporalType("dateTime"),
    "dateTime.monthStart": new TemporalType("dateTime"),
    "dateTime.weekStart": new TemporalType("dateTime"),
    "dateTime.truncHours": new TemporalType("dateTime"),
    "dateTime.truncMinutes": new TemporalType("dateTime"),
    "dateTime.truncSeconds": new TemporalType("dateTime"),
    "dateTime.truncMilliseconds": new TemporalType("dateTime"),
    "date.yearStart": new TemporalType("date"),
    "date.quarterStart": new TemporalType("date"),
    "date.monthStart": new TemporalType("date"),
    "date.weekStart": new TemporalType("date"),
    // Convert.
    "dateTime.toPlainDate": new TemporalType("date"),
    "date.toPlainDateTime": new TemporalType("dateTime"),
    // Whole-unit difference → number.
    "dateTime.daysTo": LiteralType.number,
    "dateTime.monthsTo": LiteralType.number,
    "dateTime.yearsTo": LiteralType.number,
    "date.daysTo": LiteralType.number,
    "date.monthsTo": LiteralType.number,
    "date.yearsTo": LiteralType.number,
    // Temporal arithmetic: `add(duration)` keeps the kind; `since(other)` is a Duration;
    // `duration.total(unit)` is a number. The nominator lowers these to DATEADD / DATEDIFF.
    "dateTime.add": new TemporalType("dateTime"),
    "date.add": new TemporalType("date"),
    // `since` and `until` are mirrors (`a.since(b)` is `a - b`, `a.until(b)` is `b - a`); both are a
    // Duration, and the nominator's differenceMarker is what swaps the operands. `until` missing here is
    // why it failed EARLIER than the nominator, with "Missing @resultType or @quoted in function 'until'".
    "dateTime.since": new TemporalType("duration"),
    "date.since": new TemporalType("duration"),
    "dateTime.until": new TemporalType("duration"),
    "date.until": new TemporalType("duration"),
    "duration.total": LiteralType.number,

    // Math.* — all number → number (the SQL Math-function tier).
    "Math.sign": LiteralType.number,
    "Math.abs": LiteralType.number,
    "Math.sin": LiteralType.number,
    "Math.asin": LiteralType.number,
    "Math.cos": LiteralType.number,
    "Math.acos": LiteralType.number,
    "Math.tan": LiteralType.number,
    "Math.atan": LiteralType.number,
    "Math.atan2": LiteralType.number,
    "Math.pow": LiteralType.number,
    "Math.sqrt": LiteralType.number,
    "Math.exp": LiteralType.number,
    "Math.log": LiteralType.number,
    "Math.log10": LiteralType.number,
    "Math.floor": LiteralType.number,
    "Math.ceil": LiteralType.number,
    "Math.round": LiteralType.number,
    "Math.trunc": LiteralType.number,

    // Temporal constructors (`Temporal.PlainDateTime.from(…)` etc.) → their kind. Only reached
    // when a component is non-constant (a constant construction folds to a value first).
    "PlainDateTime.from": new TemporalType("dateTime"),
    "PlainDate.from": new TemporalType("date"),
    "PlainTime.from": new TemporalType("duration"),
    "Duration.from": new TemporalType("duration"),
};

// Captured constant receivers whose methods live under a static namespace above
// (e.g. `Math.sin` → namespace "Math"). Extend this to add Date, Number, … later.
const staticNamespaceReceivers: ReadonlyMap<unknown, string> = new Map<unknown, string>([
    [Math, "Math"],
    // The Temporal constructors as static receivers, so `Temporal.PlainDateTime.from(…)`
    // dispatches and types (`.from` → the corresponding temporal kind). Constant
    // constructions are folded away by ExpressionSimplifier.
    [Temporal.PlainDateTime, "PlainDateTime"],
    [Temporal.PlainDate, "PlainDate"],
    [Temporal.PlainTime, "PlainTime"],
    [Temporal.Duration, "Duration"],
]);

// The constant value a static receiver denotes: a captured constant directly
// (`Math`), or a property off a captured namespace constant (`Temporal.PlainDateTime`
// — a two-level access that never folds, since the class is a function value).
function staticReceiverValue(obj: Expression | undefined): unknown {
    if (obj instanceof ConstantExpression)
        return obj.value;
    if (obj instanceof PropertyExpression && obj.object instanceof ConstantExpression)
        // Never read `$v` — see constValueOf. A `.$v` receiver has a declared type, so the dispatch above
        // has already keyed off it and never falls through to a static receiver.
        return obj.propertyName === "$v" ? undefined
            : (obj.object.value as Record<string, unknown> | null | undefined)?.[obj.propertyName];
    return undefined;
}

// The namespace prefix for a method call's receiver, or undefined if it isn't one
// we type built-ins for. A null (unresolved) receiver is treated as a string, so
// known string methods on un-typed value columns still resolve.
function wellKnownNamespace(obj: Expression | undefined): string | undefined {
    if (obj == null)
        return undefined;
    // A captured static receiver (Math, Temporal.PlainDateTime, …) takes precedence:
    // its expression type is often null, which would otherwise fall to "string".
    const staticNs = staticNamespaceReceivers.get(staticReceiverValue(obj));
    if (staticNs != null)
        return staticNs;
    if (obj.type === LiteralType.string || obj.type === LiteralType.null)
        return "string";
    if (obj.type instanceof ArrayType || (obj.type instanceof ClassType && obj.type.constructorFunction === Array))
        return "Array";
    if (obj.type instanceof TemporalType)
        return obj.type.kind;
    if (obj.type instanceof TsVectorType)
        return "tsvector";
    if (obj.type instanceof TsQueryType)
        return "tsquery";
    return undefined;
}

// A dispatch target for the query-only tsvector / tsquery types: they have no runtime prototype
// (the interface methods never run in memory), but fromQuoted needs a non-undefined object to look
// the method name up on — the lookup returns undefined, so the method stays a residual call typed
// by wellKnownResultType and lowered by the nominator.
const tsFullTextProto: object = Object.create(null);

// The Temporal prototype to look date/time method metadata up on, by kind.
function temporalPrototype(t: TemporalType): object {
    return t.kind === "date" ? Temporal.PlainDate.prototype
        : t.kind === "time" ? Temporal.PlainTime.prototype
            : t.kind === "duration" ? Temporal.Duration.prototype
                : Temporal.PlainDateTime.prototype;
}

// Result type of a built-in `obj.<propertyName>(…)` call, from the registry above.
function wellKnownResultType(obj: Expression | undefined, propertyName: string): ResultTypeResolver | undefined {
    // `toString()` returns a string for any receiver (entity/lite/value). Whether it
    // can be translated to SQL is decided later in the binder (ToStr column for an
    // entity/lite; the value/enum cases stay residual).
    if (propertyName === "toString")
        return () => LiteralType.string;
    // `<typeExpr>.niceName()` (Signum's Type.NiceName()) over a runtime-type expression → string. The
    // runtime impl is BaseEntity's static (no Function.prototype method), so the metadata is resolved
    // here by name; the binder lowers the call to the localized name (typeNiceName).
    if (propertyName === "niceName" && obj?.type instanceof ClassType)
        return () => LiteralType.string;
    // `entity.getTsVectorColumn()` → a tsvector value (its receiver is an entity ClassType, whose
    // namespace isn't a well-known one, so it needs its own case). The QueryBinder lowers the call
    // to the table's generated tsvector column.
    if (propertyName === "getTsVectorColumn" && obj?.type instanceof ClassType)
        return () => new TsVectorType();
    // `entity.mixin(MixinClass)` → the mixin's ClassType (from the ctor argument), so a
    // following `.field` / `.collection` resolves against the mixin's reflected fields.
    if (propertyName === "mixin")
        return (_thisType: RuntimeType, argType?: RuntimeType) =>
            argType instanceof FunctionType && argType.func != null ? new ClassType(argType.func) : LiteralType.null;
    const ns = wellKnownNamespace(obj);
    if (ns == null)
        return undefined;
    const t = wellKnownResultTypes[`${ns}.${propertyName}`];
    return t == null ? undefined : () => t;
}

function calleeName(fun: Expression): string {
    return fun instanceof PropertyExpression ? fun.propertyName
        : fun instanceof ConstantExpression && typeof fun.value === "function" ? fun.value.name || "<anonymous>"
            : fun.toString();
}

// A native string method we can lower to SQL — used to pick String.prototype as
// the method-dispatch target when the receiver's type is unknown (null).
function isKnownStringMethod(propertyName: string): boolean {
    return wellKnownResultTypes[`string.${propertyName}`] != null;
}

// An Entity instance method that carries query metadata — used to dispatch on
// Entity.prototype when the receiver's static type is unknown (a member reached
// through a polymorphic combine, which has no interface type to type it).
function isEntityInstanceMethod(propertyName: string): boolean {
    return propertyName === "toLite" || propertyName === "is"
        || propertyName === "combineUnion" || propertyName === "combineCase";
}

// The runtime object to look method metadata up on for a captured static receiver
// (e.g. Math), so `Math.sin` dispatches with Math as the (this-less) target.
function staticReceiverObject(obj: Expression | undefined): object | undefined {
    const v = staticReceiverValue(obj);
    if (staticNamespaceReceivers.has(v))
        return v as object;
    // A captured helper object (e.g. `EntityContext`) or a class with static query methods
    // (e.g. `MinimumExtensions`, Signum's [SqlMethod] holders): dispatch its methods on the
    // receiver itself, so one carrying query metadata (__resultType/__sqlMethod/__quoted)
    // resolves. A method without metadata still errors below ("Missing @resultType").
    if (obj instanceof ConstantExpression && v !== null && (typeof v === "object" || typeof v === "function"))
        return v as object;
    return undefined;
}

export abstract class Expression {
    constructor(
        public readonly kind: string,
        public readonly type: RuntimeType) {
    }

    abstract toString(): string;
    // Double-dispatch into the visitor (.NET's Expression.Accept).
    abstract accept(visitor: ExpressionVisitor): Expression;


    static fromQuotedLambda<T extends Function>(lambda: Quoted<T>, types: RuntimeType[]): LambdaExpression {
        const quoted = lambda.__quoted;
        if (quoted == undefined)
            throw new Error("The following lambda has not been quoted. Are you using ts-path and quote-transformer?");

        var bindings = new Map<ExParam, Expression>();

        return fromQuoted(quoted(), types) as LambdaExpression;

            // `Temporal.X.compare(a, b) <op> 0` → `a <op> b`, in the AST. Local to the closure because it
        // recurses through `fromQuoted`.
        function tryRewriteTemporalCompare(q: ExBinary): Expression | null {
            if (mirroredOp[q[0]] == null)
                return null;

            const left = temporalCompareArgs(q[1]);
            if (left != null && isZero(q[2]))
                return fromQuoted([q[0], left[0], left[1]] as ExBinary);

            const right = temporalCompareArgs(q[2]);
            if (right != null && isZero(q[1]))
                return fromQuoted([mirroredOp[q[0]], right[0], right[1]] as ExBinary);

            return null;
        }

    function fromQuoted(q: QuotedEx, lambdaArgTypes?: RuntimeType[]): Expression {

            switch (q[0]) {
                case "c":
                    return new ConstantExpression(q[1]);
                case "p": {
                    const exp = bindings.get(q);
                    if (exp == null)
                        throw new Error("Unbound parameter found:" + q[1]);

                    return exp
                }
                case "+u":
                case "-u":
                case "~":
                case "!": {
                    const e = fromQuoted(q[1]);
                    // Fold a constant operand (PartialEval).
                    if (e instanceof ConstantExpression)
                        return new ConstantExpression(evalUnaryOp(q[0], e.value));
                    return new UnaryExpression(q[0], e);
                }
                // Short-circuit operators: build the controlling operand first; if it's a
                // constant, only the reachable branch is built — so a proven-dead branch
                // (Throw<T>(), a null-guarded member) is never converted or typed.
                case "&&": {
                    const l = fromQuoted(q[1]);
                    if (l instanceof ConstantExpression)
                        return l.value ? fromQuoted(q[2]) : l;
                    return new BinaryExpression("&&", l, fromQuoted(q[2]));
                }
                case "||": {
                    const l = fromQuoted(q[1]);
                    if (l instanceof ConstantExpression)
                        return l.value ? l : fromQuoted(q[2]);
                    return new BinaryExpression("||", l, fromQuoted(q[2]));
                }
                case "??": {
                    const l = fromQuoted(q[1]);
                    if (l instanceof ConstantExpression)
                        return l.value != null ? l : fromQuoted(q[2]);
                    return new BinaryExpression("??", l, fromQuoted(q[2]));
                }
                case "**":
                case "*":
                case "/":
                case "%":
                case "+":
                case "-":
                case "<<":
                case ">>":
                case ">>>":
                case "<":
                case "<=":
                case ">":
                case ">=":
                case "instanceof":
                case "==":
                case "!=":
                case "===":
                case "!==":
                case "&":
                case "|":
                case "^": {
                    // `Temporal.X.compare(a, b) <op> 0` → `a <op> b`. Temporal deliberately has no
                    // relational operators (its valueOf throws), so `compare` against 0 is the ONLY way to
                    // write a date/time comparison in TypeScript — where C# writes `a < b` and Signum's
                    // provider sees a plain BinaryExpression. Recognised here, at the comparison, rather
                    // than translating `compare` on its own: -1/0/1 has no SQL counterpart, but the
                    // comparison it feeds does.
                    const rewritten = tryRewriteTemporalCompare(q as ExBinary);
                    if (rewritten != null)
                        return rewritten;

                    const l = fromQuoted(q[1]);
                    const r = fromQuoted(q[2]);
                    // Fold when both operands are constants (PartialEval).
                    if (l instanceof ConstantExpression && r instanceof ConstantExpression)
                        return new ConstantExpression(evalBinaryOp(q[0], l.value, r.value));
                    return new BinaryExpression(q[0], l, r);
                }
                case "?:": {
                    const cond = fromQuoted(q[1]);
                    // Build only the reachable branch when the condition is a constant.
                    if (cond instanceof ConstantExpression)
                        return cond.value ? fromQuoted(q[2]) : fromQuoted(q[3]);
                    return new ConditionalExpression(cond, fromQuoted(q[2]), fromQuoted(q[3]));
                }
                case ".":
                case "?.":
                    return foldOrProperty(fromQuoted(q[1]), q[2], q[0] === "?.");
                case "[i]": {
                    // Computed element access `obj[index]`. Its type is the object's array
                    // element type (matching the old arrayGet result resolver); a non-array
                    // object falls back to number so the offline binder stays happy.
                    const obj = fromQuoted(q[1]);
                    const index = fromQuoted(q[2]);
                    // `E[value]` over a registered enum: TypeScript's reverse mapping, the member name.
                    if (obj instanceof ConstantExpression && obj.value != null && typeof obj.value === "object" && enumNameOf(obj.value) != null)
                        return new IndexExpression(obj, index, LiteralType.string);
                    const elementType = obj.type instanceof ArrayType && obj.type.elementType != null
                        ? obj.type.elementType : LiteralType.number;
                    return new IndexExpression(obj, index, elementType);
                }
                case "()":
                case "?.()":
                    {
                        const fun = fromQuoted(q[1]);
                        const args = q[2];
                        const optional = q[0] === "?.()";

                        // `Ctor.create({ … })` where Ctor is a View or ModelEntity subclass: build a
                        // typed instance per row. Typed as the instance (ClassType) so downstream
                        // navigation works; the QueryBinder tags the object with the ctor.
                        if (fun instanceof PropertyExpression && fun.propertyName === "create"
                            && fun.object instanceof ConstantExpression && isProjectableCtorValue(fun.object.value)) {
                            const createArgs = (args as QuotedEx[]).map(a => fromQuoted(a));
                            return new CallExpression(fun, createArgs, new ClassType(fun.object.value as Function));
                        }

                        // Constant fold (PartialEval): a call with no lambda args whose
                        // receiver/callee and args are all constant folds to a value — e.g.
                        // `Temporal.Now.plainDateISO()` — without needing __resultType, honouring
                        // the surrounding short-circuit (a dead branch was never built). Non-lambda
                        // args are built ONCE here and reused by the dispatch loop below.
                        let prebuiltArgs: Expression[] | undefined;
                        if (!(args as QuotedEx[]).some(a => a[0] === "=>")) {
                            prebuiltArgs = (args as QuotedEx[]).map(a => fromQuoted(a));

                            // `Promise.resolve(x)` is the exact DUAL of `.$v`, and carries as little SQL meaning:
                            // `.$v` unwraps Promise<T> → T for the type checker and binds as the identity, this
                            // wraps T → Promise<T> and does the same. It is what lets a `@quoted` twin of an ASYNC
                            // method keep the method signature — the body has to produce a Promise<T> to type-check,
                            // while the expression underneath is the plain translatable value. BEFORE the constant
                            // fold below, which would otherwise run it and bury the value in a one-off promise.
                            if (prebuiltArgs.length === 1 && fun instanceof PropertyExpression
                                && fun.propertyName === "resolve" && staticReceiverValue(fun.object) === Promise)
                                return prebuiltArgs[0];

                            if (prebuiltArgs.every(a => a instanceof ConstantExpression)) {
                                const folded = tryFoldCall(fun, prebuiltArgs.map(a => (a as ConstantExpression).value), optional);
                                if (folded != null)
                                    return folded;
                            }
                        }

                        let sf: QuotedFunction;
                        let obj: Expression | undefined;
                        if (fun instanceof PropertyExpression) {
                            obj = fun.object;
                            // The object to look method metadata up on. A captured static
                            // receiver (e.g. Math) dispatches on the object itself, so
                            // `Math["sin"] === Math.sin`.
                            const type = obj.type instanceof ArrayType ? OrderedQuery.prototype :
                                (obj.type === LiteralType.string || obj.type === LiteralType.null && isKnownStringMethod(fun.propertyName)) ? String.prototype :
                                    obj.type instanceof LiteType ? Lite.prototype :
                                        obj.type instanceof TemporalType ? temporalPrototype(obj.type) :
                                            obj.type instanceof TsVectorType || obj.type instanceof TsQueryType ? tsFullTextProto :
                                            obj.type instanceof ClassType ? obj.type.constructorFunction.prototype :
                                                obj.type === LiteralType.number ? Number.prototype :
                                                obj.type === LiteralType.decimal ? Decimal.prototype :
                                                    obj.type === LiteralType.boolean ? Boolean.prototype :
                                                        staticReceiverObject(obj) ??
                                                        // `toString()` is universal (Object.prototype has it),
                                                        // so it dispatches on any receiver — e.g. an enum or
                                                        // other null-typed column. The result is typed string
                                                        // by wellKnownResultType and lowered in the nominator.
                                                        (fun.propertyName === "toString" ? Object.prototype :
                                                            // An entity instance method (`toLite`/`is`/combine*) on a
                                                            // receiver whose static type was lost — e.g. a member reached
                                                            // through a polymorphic `combineCase()`/`combineUnion()` result,
                                                            // which has no interface type in altea — dispatches on
                                                            // Entity.prototype; the binder resolves it against the reference.
                                                            (obj.type === LiteralType.null && isEntityInstanceMethod(fun.propertyName)) ? Entity.prototype : undefined);

                            if (type == undefined)
                                throw new Error(`Unexpected object type when calling ${fun.propertyName}`);

                            const propertyFunction = (type as Record<string, unknown>)[fun.propertyName] as QuotedFunction | undefined;
                            // The inherited default `Entity.toString()` is `@quoted`, but its body
                            // (`niceName(this.constructor) + this.id`) is not directly bindable —
                            // especially over a polymorphic receiver. Leave it as a call so the
                            // QueryBinder expands it (per-implementation ToStr column / niceName+id).
                            // A subclass's own `@quoted` toString (a real translatable body) still inlines.
                            const isDefaultToString = fun.propertyName === "toString" && propertyFunction === Entity.prototype.toString;
                            sf = {
                                __lambdaType: getLambdaTypeResolvers(type, fun.propertyName),
                                __quoted: isDefaultToString ? undefined : propertyFunction?.__quoted,
                                __resultType: getResultTypeResolver(type, fun.propertyName) ?? wellKnownResultType(obj, fun.propertyName),
                                __methodExpander: propertyFunction?.__methodExpander,
                            };
                        } else if (fun instanceof ConstantExpression) {
                            sf = fun.value as QuotedFunction;
                        }
                        else
                            throw new Error("Unable to call function on node " + fun.toString());

                        const argsExp: Expression[] = [];
                        for (let i = 0; i < args.length; i++) {
                            const a = args[i];
                            if (a[0] == "=>") {
                                const resolver = sf.__lambdaType?.[i];

                                if (resolver == null)
                                    throw new Error(
                                        fun instanceof PropertyExpression ? `Missing @lambdaTypeForParam decorator '${fun.propertyName}' for argument '${i}'` :
                                            fun instanceof ConstantExpression ? `Missing __lambdaType property for '${(fun.value as Function).name}' for argument '${i}'` :
                                                "Unexpected");

                                const paramTypes = resolver(obj?.type ?? LiteralType.null, ...argsExp.map(a => a.type));

                                argsExp[i] = fromQuoted(a, paramTypes);
                            }
                            else {
                                // Reuse the args already built for the constant-fold check.
                                argsExp[i] = prebuiltArgs ? prebuiltArgs[i] : fromQuoted(a);
                            }
                        }

                        if (sf.__quoted) {

                            const lambda = sf.__quoted();

                            if (lambda[0] != "=>")
                                throw new Error("Unexpected non-lambda");

                            // A method's quoted body takes the receiver as its first parameter
                            // (`_this`), followed by the declared arguments; a free function's
                            // (`withQuoted((x) => …)`, a static method) parameters map straight to the
                            // call args — also when it is reached through a namespace or class
                            // (`Ns.fn(x)`), whose object is then no receiver at all.
                            const takesThis = lambda[1].length > 0 && lambda[1][0][1] === "_this";
                            const params = takesThis ? lambda[1].slice(1) : lambda[1];
                            if (takesThis && obj == null)
                                throw new Error(`Unable to expand '${calleeName(fun)}': its expression takes a receiver (this), and the call has none`);
                            if (argsExp.length > params.length)
                                throw new Error(`Unable to expand '${calleeName(fun)}': its expression takes ${params.length} argument(s), the call passes ${argsExp.length}`);
                            if (takesThis)
                                bindings.set(lambda[1][0], obj!);
                            params.forEach((p, i) => bindings.set(p, argsExp[i] ?? new ConstantExpression(undefined)));
                            var body = fromQuoted(lambda[2]);
                            lambda[1].forEach((p) => bindings.delete(p));
                            return body;
                        }

                        const getResultType = sf.__resultType;
                        if (getResultType == null) {
                            // A method on an entity receiver that can't be resolved on its
                            // (base) type — a polymorphic `@quoted` expression member reached
                            // through combineUnion()/combineCase(), whose declaring implementation
                            // isn't visible here. Emit a residual call; the QueryBinder dispatches
                            // it per-implementation and expands the @quoted body (a genuine typo
                            // then errors in the binder). Mirrors Signum, which resolves
                            // AutoExpressionField members in the QueryBinder, not before.
                            if (fun instanceof PropertyExpression && obj?.type instanceof ClassType) {
                                const call = new CallExpression(fun, argsExp, LiteralType.null);
                                call.methodExpander = sf.__methodExpander;
                                return call;
                            }
                            throw new Error(
                                fun instanceof PropertyExpression ? `Missing @resultType or @quoted in function '${fun.propertyName}'` :
                                    fun instanceof ConstantExpression ? `Missing __resultType property in function ''${(fun.value as Function).name}'` :
                                        "Unexpected"
                            );
                        }

                        // @resultType returns the unwrapped value type (identical to the type
                        // the eager Query method builds its CallExpression with) — the AST
                        // never carries a Promise, so no unwrap is needed here.
                        const resultType = getResultType(obj?.type ?? LiteralType.null, ...argsExp.map(a => a.type));
                        const call = new CallExpression(fun, argsExp, resultType);
                        call.methodExpander = sf.__methodExpander;
                        return call;
                    }
                case "=>":
                    var params = q[1].map((p, i) => new ParameterExpression(p[1], lambdaArgTypes![i]));

                    q[1].forEach((p, i) => bindings.set(p, params[i]));
                    var body = fromQuoted(q[2]);
                    q[1].forEach((p, i) => bindings.delete(p));

                    return new LambdaExpression(params, body);

                case "{}": {
                    const objectProperties: Record<string, Expression> = {};
                    for (const [name, value] of Object.entries(q[1]))
                        objectProperties[name] = fromQuoted(value);
                    // Fold an all-constant object literal to a constant value.
                    if (Object.values(objectProperties).every(v => v instanceof ConstantExpression))
                        return new ConstantExpression(Object.fromEntries(Object.entries(objectProperties).map(([k, v]) => [k, (v as ConstantExpression).value])));
                    return new ObjectExpression(objectProperties);
                }
                case "new": {
                    const newArgs = q[2].map(arg => fromQuoted(arg));
                    // Fold `new Ctor(...const)` to the constructed value.
                    if (newArgs.every(a => a instanceof ConstantExpression))
                        return new ConstantExpression(new (q[1] as new (...a: unknown[]) => unknown)(...newArgs.map(a => (a as ConstantExpression).value)));
                    return new NewExpression(q[1], newArgs);
                }
                case "as": {
                    const inner = fromQuoted(q[1]);
                    // A cast is a runtime no-op; a constant passes straight through.
                    if (inner instanceof ConstantExpression)
                        return inner;
                    return new CastExpression(inner, resolveCastType(q[2]));
                }
                default:
                    throw new Error(`Unsupported quoted expression: ${JSON.stringify(q)}`);
            }
        }
    }

}

export class ConstantExpression extends Expression {
    constructor(
        public readonly value: unknown,
        type?: RuntimeType
    ) {
        super("c", type ?? ConstantExpression.calculateType(value));
    }

    private static calculateType(value: unknown): RuntimeType {
        if (value == null)
            return LiteralType.null;
        if (typeof value === "number")
            return LiteralType.number;
        if (typeof value === "bigint")
            return LiteralType.bigint;
        if (typeof value === "string")
            return LiteralType.string;
        if (typeof value === "boolean")
            return LiteralType.boolean;
        if (typeof value === "object") {
            // A captured array → ArrayType (element type inferred from the first
            // element), so `list.some(…)` / `.every(…)` / `.includes(…)` dispatch via
            // the OrderedQuery prototype (which carries the quote decorators) rather
            // than the bare Array.prototype.
            if (Array.isArray(value))
                return new ArrayType(value.length ? ConstantExpression.calculateType(value[0]) : LiteralType.null);
            // A captured Query types as what it yields — its expression's ArrayType — exactly as a captured
            // array does, so a lambda over it (`employees.some(e => e.is(x))`) gets its element type. The
            // QueryBinder splices the query in later (visitConstant); typed as ClassType(Query), the lambda's
            // parameter had no type and every member call on it failed ("Unexpected object type when calling").
            if (value instanceof Query && value.expression.type instanceof ArrayType)
                return value.expression.type;
            // A captured Lite must type as LiteType(entity), not ClassType(LiteImp) — else
            // `entityTypeOf`/`.entity` can't unwrap it (e.g. `female.toLite().inDB(a2 => a2.friends)`
            // constant-folds `toLite()` to a Lite value; without this its members won't resolve).
            if (value instanceof Lite)
                return new LiteType(new ClassType(value.entityType));
            if (value.constructor == Object)
                return new ObjectType({});

            return new ClassType((value as {}).constructor);
        }
        if (typeof value === "function") {
            return new FunctionType(value, LiteralType.null/* unknown */);
        }

        throw new Error("Unexpected");
    }

    toString(): string {

        if (typeof this.value == "function")
            return this.value.name ?? "<<function>>";

        return `${this.value}`;
    }

    accept(visitor: ExpressionVisitor): Expression {
        return visitor.visitConstant(this);
    }
}

export class UnaryExpression extends Expression {
    constructor(
        public readonly kind: OpUnary,
        public readonly expression: Expression) {

        var type = kind == "!" ? LiteralType.boolean :
            kind == "~" ? LiteralType.number :
                kind == "-u" ? LiteralType.number :
                    kind == "+u" ? LiteralType.number : undefined;

        if (type == undefined)
            throw new Error("Unexpected kind " + kind);

        super(kind, type);
    }

    toString(): string {
        return `(${(this.kind == "-u" ? "-" : this.kind == "+u" ? "+" : this.kind)}${this.expression.toString()}`;
    }

    accept(visitor: ExpressionVisitor): Expression {
        return visitor.visitUnary(this);
    }

    updateUnary(expression: Expression): UnaryExpression {
        if (this.expression == expression)
            return this;

        return new UnaryExpression(this.kind, expression);
    }
}

export class BinaryExpression extends Expression {
    constructor(
        public readonly kind: OpBinary,
        public readonly left: Expression,
        public readonly right: Expression
    ) {
        super(kind, BinaryExpression.calculateType(kind, left, right));
    }

    private static calculateType(operator: OpBinary, left: Expression, right: Expression): RuntimeType {
        switch (operator) {
            // `+` is string concatenation when either side is a string (JS/C# `+`
            // semantics), and the result stays string so it propagates up a chain like
            // `name + " (" + year + ")"` — otherwise a composite concat node reads as
            // numeric and the formatter would emit arithmetic `+` instead of `||`/CAST.
            case "+":
                return (left.type === LiteralType.string || right.type === LiteralType.string)
                    ? LiteralType.string
                    : LiteralType.number;
            case "**":
            case "*":
            case "/":
            case "%":
            case "-":
                return LiteralType.number;
            case "<":
            case "<=":
            case ">":
            case ">=":
            case "==":
            case "!=":
            case "===":
            case "!==":
            case "instanceof":
                return LiteralType.boolean;
            case "&&":
            case "||":
            case "??":
                return left.type ?? right.type;
            // Add more cases as needed
            default:
                throw new Error("Unexpected operator " + operator);
        }
    }

    toString(): string {
        return `(${this.left.toString()} ${this.kind} ${this.right.toString()})`;
    }

    accept(visitor: ExpressionVisitor): Expression {
        return visitor.visitBinary(this);
    }

    updateBinary(left: Expression, right: Expression): BinaryExpression {
        if (this.left === left && this.right === right) {
            return this;
        }

        return new BinaryExpression(this.kind, left, right);
    }
}

export class ConditionalExpression extends Expression {
    constructor(
        public readonly condition: Expression,
        public readonly whenTrue: Expression,
        public readonly whenFalse: Expression
    ) {
        super("?:", ConditionalExpression.calculateType(whenTrue, whenFalse));
    }

    // The VALUE branch is what a conditional is worth; a `null` branch only says the value may be absent.
    //
    // `null` is a real type here (`LiteralType.null`), so the plain `whenTrue.type || whenFalse.type`
    // typed `x == null ? null : <number>` as `null` — and `ExpressionContainer.register` then refused the
    // whole expression with "its tail method is neither @quoted nor @resultType (a forgotten @quoted?)",
    // which names the wrong thing entirely. Three of the log tables' `Duration` helpers were written
    // null-first and had to be spelled value-first to work around it; the spelling is free again.
    //
    // Only that one case changes: anything else still takes the true branch, falling back to the false
    // one exactly as before.
    private static calculateType(whenTrue: Expression, whenFalse: Expression): RuntimeType {
        const t = whenTrue.type, f = whenFalse.type;
        return isNullLiteral(t) && f != null && !isNullLiteral(f) ? f : (t || f);
    }

    toString(): string {
        return `(${this.condition.toString()} ? ${this.whenTrue.toString()} : ${this.whenFalse.toString()})`;
    }

    accept(visitor: ExpressionVisitor): Expression {
        return visitor.visitConditional(this);
    }

    updateConditional(condition: Expression, whenTrue: Expression, whenFalse: Expression): ConditionalExpression {
        if (this.condition === condition && this.whenTrue === whenTrue && this.whenFalse === whenFalse) {
            return this;
        }

        return new ConditionalExpression(condition, whenTrue, whenFalse);
    }
}

export class PropertyExpression extends Expression {
    constructor(
        public readonly object: Expression,
        public readonly propertyName: string,
        public readonly isOptionalChaining: boolean = false
    ) {
        super(".", PropertyExpression.calculateType(object, propertyName));
    }

    private static calculateType(object: Expression, propertyName: string): RuntimeType {
        if (object instanceof ObjectExpression)
            return object.properties[propertyName]?.type ?? LiteralType.null;

        // `cache().$v` over a STABLE promise types as the cache DECLARED, never as anything read off the
        // value: a lambda is converted wherever it is written — a fluent builder call included — with no
        // async boundary around it to await a cold cache. That declared type is what dispatches the members
        // and methods called on the value (an ArrayType picks OrderedQuery.includes, a ClassType the class
        // own @quoted methods), so it has to be right BEFORE the value exists. The binder folds the value
        // in later (QueryBinder.bindMember), inside a region that can load it.
        if (propertyName === "$v" && object instanceof ConstantExpression && isQueryReadablePromise(object.value))
            return stableRuntimeType(object.value);

        return resolveMemberType(object.type, propertyName);
    }

    toString(): string {
        const operatorString = this.isOptionalChaining ? "?. " : ".";

        let baseStr = this.object.toString();
        if (!(
            this.object instanceof ParameterExpression ||
            this.object instanceof ConstantExpression ||
            this.object instanceof PropertyExpression ||
            this.object instanceof CallExpression))
            baseStr = "(" + baseStr + ")";

        return `${baseStr}${operatorString}${this.propertyName}`;
    }

    accept(visitor: ExpressionVisitor): Expression {
        return visitor.visitProperty(this);
    }

    updateProperty(object: Expression): PropertyExpression {
        if (this.object === object) {
            return this;
        }

        return new PropertyExpression(object, this.propertyName, this.isOptionalChaining);
    }
}

// Computed element access `object[index]` (the front-end counterpart of ExProperty's named
// `.member`). The type is the object's array element type. The QueryBinder lowers it to a
// SqlArrayIndexExpression (`(...)[i]`, Postgres 1-based); it exists only up to binding.
export class IndexExpression extends Expression {
    constructor(
        public readonly object: Expression,
        public readonly index: Expression,
        type: RuntimeType,
    ) {
        super("[i]", type);
    }

    toString(): string {
        return `${this.object.toString()}[${this.index.toString()}]`;
    }

    accept(visitor: ExpressionVisitor): Expression {
        return visitor.visitIndex(this);
    }

    updateIndex(object: Expression, index: Expression): IndexExpression {
        if (this.object === object && this.index === index)
            return this;
        return new IndexExpression(object, index, this.type);
    }
}

// A method-call expander (Signum's IMethodExpander.Expand): rewrites a marked method
// call into another source expression during ExpressionSimplifier, before binding.
// `instance` is the receiver (undefined for a static call); `args` are the visited
// arguments (a selector arrives as a LambdaExpression).
export type MethodExpander = (instance: Expression | undefined, args: readonly Expression[]) => Expression;

// `__methodExpander` needs the Expression API, which entities/ can't depend on, so it
// is added to the entity-side QuotedFunction carrier here by declaration merging
// (Signum's [MethodExpander] attribute). fromQuoted reads it off the called method.
declare module "../runtimeTypes" {
    interface QuotedFunction<T extends Function = Function> {
        __methodExpander?: MethodExpander;
    }
}

export class CallExpression extends Expression {
    // Set by fromQuoted when the called method carries a `@methodExpander` — the
    // simplifier invokes it to expand the call before it reaches the binder.
    methodExpander?: MethodExpander;

    constructor(
        public readonly func: Expression,
        public readonly args: readonly Expression[],
        public readonly type: RuntimeType,
        public readonly isOptionalChaining: boolean = false
    ) {
        super("()", type);
    }

    toString(): string {
        const operatorString = !this.isOptionalChaining ? "" : "?.";
        const argumentsString = this.args.map(arg => arg.toString()).join(', ');

        var baseStr = this.func.toString();
        if (!(
            this.func instanceof ParameterExpression ||
            this.func instanceof ConstantExpression ||
            this.func instanceof PropertyExpression ||
            this.func instanceof CallExpression))
            baseStr = "(" + baseStr + ")";

        return `${baseStr}${operatorString}(${argumentsString})`;
    }

    accept(visitor: ExpressionVisitor): Expression {
        return visitor.visitCall(this);
    }

    updateCall(func: Expression, args: readonly Expression[]): CallExpression {
        if (this.func === func && this.args === args) {
            return this;
        }

        // The expander travels with the call: a visitor that rewrites the receiver or an argument (a
        // parameter replaced by an expanded condition's receiver) must not turn it into an untranslatable call.
        const call = new CallExpression(func, args, this.type, this.isOptionalChaining);
        call.methodExpander = this.methodExpander;
        return call;
    }
}

export class ParameterExpression extends Expression {
    constructor(
        public readonly name: string,
        type: RuntimeType
    ) {
        super("p", type);
    }

    toString(): string {
        return this.name;
    }

    accept(visitor: ExpressionVisitor): Expression {
        return visitor.visitParameter(this);
    }
}

export class LambdaExpression extends Expression {
    constructor(
        public readonly parameters: ParameterExpression[],
        public readonly body: Expression
    ) {
        super("=>", new FunctionType(undefined, body.type));
    }

    toString(): string {
        const parametersString = this.parameters.map(param => param.toString()).join(', ');
        return `${parametersString} => ${this.body.toString()}`;
    }

    accept(visitor: ExpressionVisitor): Expression {
        return visitor.visitLambda(this);
    }

    updateLambda(parameters: ParameterExpression[], body: Expression): LambdaExpression {
        if ((this.parameters === parameters || this.parameters.length == parameters.length && this.parameters.every((param, index) => param === parameters[index]))
            && this.body === body) {
            return this;
        }

        return new LambdaExpression(parameters, body);
    }
}

export class ObjectExpression extends Expression {
    constructor(
        public readonly properties: Readonly<Record<string, Expression>>,
        // When set (via a `Ctor.create({ … })` projection over a `View` subclass) the
        // projector materialises `Ctor.create({ … })` per row instead of a plain object
        // literal — so a query can build typed instances (e.g. DiffTable / DiffColumn).
        public readonly ctor?: Function,
    ) {
        var type = new ObjectType(Object.fromEntries(Object.entries(properties).map(([name, exp]) => [name, exp.type])));

        super("{}", type);
    }

    toString(): string {
        const propertiesString = Object.entries(this.properties)
            .map(([name, value]) => `${name}: ${value.toString()}`)
            .join(',\n');

        return `${this.ctor?.name ?? ""}{\n${propertiesString}\n}`;
    }

    accept(visitor: ExpressionVisitor): Expression {
        return visitor.visitObject(this);
    }

    updateObject(properties: Record<string, Expression>): ObjectExpression {
        if (this.properties === properties) {
            return this;
        }

        return new ObjectExpression(properties, this.ctor);
    }
}

export class NewExpression extends Expression {
    constructor(
        public readonly constructorFunction: Function,
        public readonly args: ReadonlyArray<Expression>
    ) {
        super("new", new ClassType(constructorFunction));
    }

    toString(): string {
        const argumentsString = this.args.map(arg => arg.toString()).join(', ');
        return `new ${this.constructorFunction.toString()}(${argumentsString})`;
    }

    accept(visitor: ExpressionVisitor): Expression {
        return visitor.visitNew(this);
    }

    updateNew(args: ReadonlyArray<Expression>): NewExpression {
        if (this.args === args) {
            return this;
        }

        return new NewExpression(this.constructorFunction, args);
    }
}

// `x as T` cast. The target type comes from the quoted name string: primitive
// keywords map to LiteralType; an entity/embedded name resolves to a ClassType
// via the registry. The binder uses this to re-type a value and to narrow a
// polymorphic reference (ImplementedBy/ImplementedByAll).
export class CastExpression extends Expression {
    constructor(
        public readonly expression: Expression,
        type: RuntimeType,
    ) {
        super("as", type);
    }

    toString(): string {
        return `(${this.expression.toString()} as ${this.type.constructor.name})`;
    }

    accept(visitor: ExpressionVisitor): Expression {
        return visitor.visitCast(this);
    }

    updateCast(expression: Expression): CastExpression {
        if (this.expression === expression)
            return this;
        return new CastExpression(expression, this.type);
    }
}

function resolveCastType(name: string): RuntimeType {
    switch (name) {
        case "number": return LiteralType.number;
        case "string": return LiteralType.string;
        case "boolean": return LiteralType.boolean;
    }
    const ctor = resolveType(name);
    return ctor != null ? new ClassType(ctor) : LiteralType.null;
}

function getType(object: Expression, propertyName: string): RuntimeType {
    throw new Error("Function not implemented.");
}
