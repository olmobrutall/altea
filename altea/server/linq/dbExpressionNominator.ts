import {
    Expression, BinaryExpression, UnaryExpression, ConditionalExpression,
    ConstantExpression, CastExpression, CallExpression, PropertyExpression,
    ParameterExpression, LambdaExpression, ObjectExpression,
} from "./expressions";
import { inSql, toInt, toLong, Temporal, Decimal } from "../../data/basics";
import {
    ColumnExpression, SqlConstantExpression, SqlLiteralExpression, PrimaryKeyExpression,
    IsNullExpression, IsNotNullExpression, LikeExpression, SqlColumnListExpression, SqlFunctionExpression, SqlCastExpression,
    AggregateExpression, AggregateRequestsExpression, CaseExpression, When, ScalarExpression, ExistsExpression, InExpression,
    ProjectionExpression, ToDayOfWeekExpression, SqlArrayIndexExpression,
} from "./expressions.sql";
import { EnumType, LiteralType, TemporalType, TsVectorType, TsQueryType, RuntimeType } from "../runtimeTypes";
import { enumEntityMembers } from "../../data/enumEntity";
import { CultureInfo } from "../../data/utils/cultureInfo";
import { shortDateFormat } from "../../data/globals/dateTimeExtensions";
import { DbExpressionVisitor } from "./visitors/DbExpressionVisitor";

// A since() difference marker — a SqlFunctionExpression carrying (start, end) until
// duration.total(unit) turns it into a real DATEDIFF. Never reaches the formatter.
const TIMESPAN_MARKER = "__timespan__";

// Binary operators that a projection leaves for CLIENT-SIDE evaluation (the reader combines
// the selected leaf columns) rather than nominating to a SQL column: arithmetic, comparison
// and string concatenation (`+`). Logical (`&&`/`||`), coalesce (`??`) and bitwise stay in
// SQL. Only applies outside a full-translate / inside-CASE context; `InSql()` overrides it.
const CLIENT_PROJECTOR_OPS = new Set<string>([
    "+", "-", "*", "/", "%",
    "<", "<=", ">", ">=", "==", "!=", "===", "!==",
]);

// The captured Temporal class → the kind its `from({…})` constructs. A date/time literal
// (`Temporal.PlainDate.from({ year, month, day })`, the altea analog of Signum's
// `new DateTime(…)`) is translated to a SQL date-part constructor here, mirroring Signum's
// DbExpressionNominator.VisitNew.
type TemporalKind = "dateTime" | "date" | "time" | "duration";
const TEMPORAL_CTOR_KINDS: ReadonlyMap<unknown, TemporalKind> = new Map<unknown, TemporalKind>([
    [Temporal.PlainDateTime, "dateTime"],
    [Temporal.PlainDate, "date"],
    [Temporal.PlainTime, "time"],
    [Temporal.Duration, "duration"],
]);

// A type the reader can operate on with a plain JS operator (`+`, `<`, …). Arithmetic /
// comparison over these can move client-side; other types must stay in SQL — a
// Temporal (date/time) throws on JS `-`/`<` (`valueOf`), and Decimal/entity/etc. don't
// compare with native operators either. Enums materialise as their numeric value.
function isClientScalar(t: RuntimeType | undefined): boolean {
    return t === LiteralType.number || t === LiteralType.string || t === LiteralType.boolean
        || t instanceof EnumType;
}

// A constant string expression's value — the shape a unit name or an option value arrives in, either as a
// ConstantExpression the binder folded or as an already-lowered SqlConstantExpression.
function constantString(e: Expression | undefined): string | undefined {
    if (e instanceof ConstantExpression || e instanceof SqlConstantExpression)
        return typeof e.value === "string" ? e.value : undefined;
    return undefined;
}

// A constant options object's own keys (`{ unit }`, `{ largestUnit }`, …), in either shape: an un-folded
// object literal, or one the binder folded into a constant. `undefined` means "not a constant object", so
// the caller can refuse rather than guess.
function optionKeys(arg: Expression): readonly string[] | undefined {
    if (arg instanceof ObjectExpression)
        return Object.keys(arg.properties);
    if (arg instanceof ConstantExpression && arg.value != null && typeof arg.value === "object")
        return Object.keys(arg.value as object);
    return undefined;
}

// The unit argument of `Duration.total(…)`, in EITHER of the two forms Temporal accepts: a bare string
// (`total("milliseconds")`) or the options object (`total({ unit: "milliseconds" })`). Only the first was
// recognised before, so a body written in the second — the form every in-memory duration helper in the
// workspace uses (altea-processes / -scheduler / -migrations) — failed at query time with "the method
// 'total' cannot be translated to SQL".
//
// Returns the unit NAME, normalized to the plural spelling the tables below are keyed by: Temporal accepts
// `"minute"` and `"minutes"` interchangeably everywhere, and a singular one used to resolve to `undefined`
// — i.e. "not translatable", silently. `CaseActivityEntity.durationRealTime()` is written with the
// singular and is `@quoted`, so it could not lower. Undefined here means "not a CONSTANT unit at all"
// (a variable unit, which no dialect can take); an unknown NAME is the caller's to reject, by name.
function durationUnit(arg: Expression): string | undefined {
    const plural = (u: string | undefined): string | undefined => u == null ? undefined : (u.endsWith("s") ? u : u + "s");

    // `total("milliseconds")`
    const bare = constantString(arg);
    if (bare != null)
        return plural(bare);

    // `total({ unit: "milliseconds" })` — either an un-folded object literal…
    if (arg instanceof ObjectExpression)
        return plural(constantString(arg.properties["unit"]));
    // …or one the binder folded into a constant object.
    if (arg instanceof ConstantExpression && arg.value != null && typeof arg.value === "object") {
        const unit = (arg.value as { unit?: unknown }).unit;
        return typeof unit === "string" ? plural(unit) : undefined;
    }
    return undefined;
}

// Temporal unit → SQL DATEADD/DATEPART part + seconds-per-unit, keyed by Temporal.Duration's plural field
// names. This is the DATEADD table (`Temporal.add({ years: 1 })`), where every unit is legitimate because
// DATEADD adds a CALENDAR unit. It is deliberately NOT the table `total()` uses — see TOTAL_UNITS.
const DIFF_UNITS: Record<string, { ss: string; seconds: number }> = {
    years: { ss: "year", seconds: 31557600 },
    months: { ss: "month", seconds: 2629800 },
    weeks: { ss: "week", seconds: 604800 },
    days: { ss: "day", seconds: 86400 },
    hours: { ss: "hour", seconds: 3600 },
    minutes: { ss: "minute", seconds: 60 },
    seconds: { ss: "second", seconds: 1 },
    milliseconds: { ss: "millisecond", seconds: 0.001 },
};

// The units `duration.total(unit)` lowers, and how — the port of Signum's `TrySqlDifference`
// (DbExpressionNominator.cs). Two divergences from DIFF_UNITS above, both deliberate:
//
//  1. **`datePart` is FINER than the requested unit, and `divisor` converts.** SQL Server's DATEDIFF
//     counts BOUNDARIES CROSSED, not elapsed time: `DATEDIFF(hour, '01:59', '02:01')` is 1, where
//     `.total({ unit: "hours" })` must be 0.0333. So Signum never asks DATEDIFF for the unit it wants —
//     it asks the next finer one and divides, which is what these pairs are. altea used to ask for the
//     requested unit directly, so the SQL Server answer was a boundary count while Postgres (which
//     divides EXTRACT(EPOCH …), and was always right) answered elapsed time — the same expression
//     returning different numbers on the two providers. The residual truncation is Signum's: a `days`
//     total is exact to the minute, a `seconds` total to the millisecond.
//  2. **years / months / weeks are ABSENT, so they are refused.** Signum's switch throws on them for a
//     reason that no divisor can fix: Postgres would divide epoch seconds by an AVERAGE year (365.25 d)
//     while SQL Server counts calendar-year boundaries, so the two providers would disagree by design,
//     not by rounding. They stay in DIFF_UNITS because DATEADD's calendar semantics are well defined.
const TOTAL_UNITS: Record<string, { datePart: string; divisor: number; seconds: number }> = {
    days: { datePart: "minute", divisor: 60 * 24, seconds: 86400 },
    hours: { datePart: "minute", divisor: 60, seconds: 3600 },
    minutes: { datePart: "second", divisor: 60, seconds: 60 },
    seconds: { datePart: "millisecond", divisor: 1000, seconds: 1 },
    milliseconds: { datePart: "millisecond", divisor: 1, seconds: 0.001 },
};

// Port of Signum's DbExpressionNominator. Like Signum's it does two jobs in one
// bottom-up pass and is a DbExpressionVisitor (dispatch is `accept` double-dispatch):
//
//  1. **Translate** the residual method-call nodes the binder leaves behind
//     (`a.name.indexOf(…)`, `a.name.toLowerCase()`, …) into SQL expressions
//     (`SqlFunctionExpression`/`LikeExpression`/arithmetic) — the port of
//     `HardCodedMethods`. Translation lives here, not in the binder, matching C#.
//  2. **Nominate** the maximal server-evaluable subtrees: a node is a candidate
//     iff its type is server-supported and all its (already-rewritten) children
//     are candidates. The maximal candidate subtrees become SELECT columns.
//
// Because step 1 rewrites nodes, each composite override nominates the *rebuilt*
// node and inspects the *rebuilt* children (the base DbExpressionVisitor rebuilds a
// node when a child changed, and returns it unchanged otherwise). The default base
// traversal already recurses into and doesn't nominate the client-materialised
// nodes (Entity / Embedded / Mixin / LiteReference / object & `new` literals).
class DbExpressionNominator extends DbExpressionVisitor {
    private readonly candidates = new Set<Expression>();

    // `fullTranslate` = the FullNominate path (WHERE / ORDER BY / predicate), where the whole
    // expression must live in SQL. There a day-of-week VALUE compared in a predicate has its
    // ISO conversion folded into server SQL (coerceDayOfWeek). In the plain `nominate` path (a
    // projector) the comparison stays client-side over the raw column, so the conversion never
    // contaminates the SELECT.
    // > 0 while visiting the children of a SQL-mandatory node (a CASE, function, cast, LIKE,
    // aggregate, array index): a composite (arithmetic / comparison / conditional / concat)
    // found there is kept in SQL — its parent must nominate as one self-contained server
    // expression, never split into client-side pieces the reader can't recombine into e.g. a
    // `FLOOR(year + 0.5)`. Generalises Signum's insideCase to every enclosing SQL node.
    private mustNominateDepth = 0;

    // Visit under a "must nominate" scope, so composites in the built subtree stay server-side.
    private nominateChildren<T>(build: () => T): T {
        this.mustNominateDepth++;
        try { return build(); }
        finally { this.mustNominateDepth--; }
    }

    // `aggressive` = Signum's group-key / distinct nomination: like fullTranslate it forces
    // composite operators (arithmetic / comparison / conditional / concat) into SQL, so a
    // DISTINCT or GROUP BY key dedupes/groups on the COMPUTED value rather than its raw leaf
    // columns. It differs from fullTranslate only in intent (a projected key, not a predicate).
    constructor(private readonly isPostgres: boolean, private readonly fullTranslate: boolean = false, private readonly aggressive: boolean = false) {
        super();
    }

    // Signum's DbExpressionNominator.IsFullNominateOrAggresive: the projection carve-outs
    // (lazy client-side arithmetic / comparison / conditional / concat) apply only when this
    // is false — i.e. a plain projection. A predicate (fullTranslate) or a group key / distinct
    // (aggressive) keeps everything in SQL.
    private get isFullNominateOrAggresive(): boolean {
        return this.fullTranslate || this.aggressive;
    }

    // Translate + nominate: returns the rewritten tree and the candidate set (the
    // server-evaluable subtrees of it). Mirrors C#'s `Nominate(e, out newExpression)`.
    // `aggressive` forces full nomination for a group key / distinct projector.
    static nominate(expr: Expression, isPostgres: boolean, aggressive = false): { candidates: Set<Expression>; expression: Expression } {
        const n = new DbExpressionNominator(isPostgres, /* fullTranslate */ false, aggressive);
        const expression = n.visit(expr);
        return { candidates: n.candidates, expression };
    }

    // Translate only (no candidate set needed) — for WHERE / ORDER BY / aggregate
    // arguments, where the rewritten predicate/key is what we want. Mirrors C#'s
    // `FullNominate`, minus the "throws if anything is left untranslated" assertion.
    static translate(expr: Expression, isPostgres: boolean): Expression {
        return new DbExpressionNominator(isPostgres, /* fullTranslate */ true).visit(expr);
    }

    private add<T extends Expression>(expression: T): T {
        this.candidates.add(expression);
        return expression;
    }

    private has(expression: Expression | undefined): boolean {
        return expression != null && this.candidates.has(expression);
    }

    // Nominate `node` iff every (rewritten) child is already a candidate.
    private nominateIfAll<T extends Expression>(node: T, children: readonly (Expression | undefined)[]): T {
        if (children.every(c => c == null || this.has(c)))
            this.add(node);
        return node;
    }

    // ---- leaf server values: always candidates ---------------------------

    override visitColumn(column: ColumnExpression): Expression {
        return this.add(column);
    }

    override visitSqlConstant(sqlConstant: SqlConstantExpression): Expression {
        if (this.leaveNullInline(sqlConstant.value))
            return sqlConstant;
        return this.add(sqlConstant);
    }

    override visitSqlLiteral(sqlLiteral: SqlLiteralExpression): Expression {
        return this.add(sqlLiteral);
    }

    override visitConstant(constant: ConstantExpression): Expression {
        if (this.leaveNullInline(constant.value))
            return constant;
        return this.add(constant);
    }

    // A bare NULL selected as its own column is typed `text` by Postgres, which then clashes
    // in a downstream CASE (`CASE … THEN <that null column> ELSE <int> END`). In a plain
    // projection leave a NULL constant UN-nominated so it stays inline for the reader — and so
    // an aggressive re-nomination (a DISTINCT / GROUP BY key over the value) renders it inline
    // in the CASE, where the DBMS infers its type from the other branch. Non-null constants and
    // full-translate / group-key contexts still nominate normally.
    private leaveNullInline(value: unknown): boolean {
        return value == null && !this.isFullNominateOrAggresive && this.mustNominateDepth === 0;
    }

    // The id wrapper recurses to its column (rebuilding if it changed) but is not
    // itself a column candidate.
    override visitPrimaryKey(pk: PrimaryKeyExpression): Expression {
        return super.visitPrimaryKey(pk);
    }

    // ---- composite SQL nodes: candidate iff every operand is -------------

    override visitIsNull(node: IsNullExpression): Expression {
        const r = this.nominateChildren(() => super.visitIsNull(node) as IsNullExpression);
        return this.nominateIfAll(r, [r.expression]);
    }

    override visitIsNotNull(node: IsNotNullExpression): Expression {
        const r = this.nominateChildren(() => super.visitIsNotNull(node) as IsNotNullExpression);
        return this.nominateIfAll(r, [r.expression]);
    }

    override visitLike(node: LikeExpression): Expression {
        const r = this.nominateChildren(() => super.visitLike(node) as LikeExpression);
        return this.nominateIfAll(r, [r.expression, r.pattern]);
    }

    override visitSqlFunction(node: SqlFunctionExpression): Expression {
        const r = this.nominateChildren(() => super.visitSqlFunction(node) as SqlFunctionExpression);
        return this.nominateIfAll(r, [r.object, ...r.arguments]);
    }

    override visitSqlColumnList(node: SqlColumnListExpression): Expression {
        const r = this.nominateChildren(() => super.visitSqlColumnList(node) as SqlColumnListExpression);
        return this.nominateIfAll(r, r.columns);
    }

    override visitArrayIndex(node: SqlArrayIndexExpression): Expression {
        const r = this.nominateChildren(() => super.visitArrayIndex(node) as SqlArrayIndexExpression);
        return this.nominateIfAll(r, [r.array, r.index]);
    }

    override visitSqlCast(node: SqlCastExpression): Expression {
        const r = this.nominateChildren(() => super.visitSqlCast(node) as SqlCastExpression);
        return this.nominateIfAll(r, [r.expression]);
    }

    override visitAggregate(node: AggregateExpression): Expression {
        const r = this.nominateChildren(() => super.visitAggregate(node) as AggregateExpression);
        return this.nominateIfAll(r, r.arguments);
    }

    // A deferred group aggregate is nominated as a whole (so the column projector
    // emits a column for it); its inner aggregate belongs to the group-by select's
    // scope, so we don't recurse. AggregateRewriter rewrites it into a real column
    // before formatting. Mirrors Signum's `!innerProjection → Add(request)`.
    override visitAggregateRequest(node: AggregateRequestsExpression): Expression {
        return this.add(node);
    }

    override visitCase(node: CaseExpression): Expression {
        // Visit the branches under nominateChildren so a composite among them stays in SQL
        // (see visitBinary): a CASE must translate as one self-contained server column, never
        // split into client-side pieces that would leave a CASE in the projector.
        const r = this.nominateChildren(() => super.visitCase(node) as CaseExpression);
        return this.nominateIfAll(r, [...r.whens.flatMap(w => [w.condition, w.value]), r.defaultValue]);
    }

    override visitUnary(node: UnaryExpression): Expression {
        const r = super.visitUnary(node) as UnaryExpression;
        if (!this.isFullNominateOrAggresive && this.mustNominateDepth === 0 && isClientScalar(r.expression.type))
            return r;
        return this.nominateIfAll(r, [r.expression]);
    }

    override visitCast(node: CastExpression): Expression {
        const r = super.visitCast(node) as CastExpression;
        return this.nominateIfAll(r, [r.expression]);
    }

    override visitBinary(node: BinaryExpression): Expression {
        let r = super.visitBinary(node) as BinaryExpression;
        // A day-of-week operand compared in SQL folds its ISO conversion inline here.
        const left = this.coerceDayOfWeek(r.left);
        const right = this.coerceDayOfWeek(r.right);
        if (left !== r.left || right !== r.right)
            r = new BinaryExpression(r.kind, left, right);
        // Lazy projector (Signum's DbExpressionNominator): in a projection — not a
        // full-translate context (WHERE / ORDER BY / aggregate) and not inside a nominated
        // CASE — user arithmetic, comparison and string concatenation are left UN-nominated
        // so the ColumnProjector selects only their leaf columns and the reader combines
        // them client-side, relieving the DBMS. `inSql()` forces the subtree back into SQL
        // (see visitCall). Logical/coalesce/bitwise stay nominated (SQL three-valued logic /
        // COALESCE). A concat inside a CASE stays SQL so the whole CASE is one server column.
        if (!this.isFullNominateOrAggresive && this.mustNominateDepth === 0
            && CLIENT_PROJECTOR_OPS.has(r.kind) && isClientScalar(r.left.type) && isClientScalar(r.right.type))
            return r;
        return this.nominateIfAll(r, [r.left, r.right]);
    }

    override visitConditional(node: ConditionalExpression): Expression {
        const r = super.visitConditional(node) as ConditionalExpression;
        // A projected conditional is evaluated client-side (a JS ternary in the reader);
        // only a full-translate / group-key / inside-CASE conditional becomes a SQL CASE.
        if (!this.isFullNominateOrAggresive && this.mustNominateDepth === 0)
            return r;
        return this.nominateIfAll(r, [r.condition, r.whenTrue, r.whenFalse]);
    }

    // ---- method-call translation (HardCodedMethods) ----------------------
    // The binder leaves recognised SQL functions as a residual CallExpression with
    // a bound receiver (`CallExpression(PropertyExpression(<column>, name), args)`).
    // Here we visit the receiver/args (translating + nominating them) and lower the
    // call to its SQL form, then nominate the lowered server expression.

    override visitCall(node: CallExpression): Expression {
        // inSql(x) (Signum's LinqHints.InSql, handled in its DbExpressionNominator.VisitMethodCall):
        // visit the argument fully in SQL and nominate it as one server expression, then strip
        // the call — forcing the subtree into SQL and defeating the lazy projector. In a
        // full-translate context it is a no-op beyond stripping.
        if (node.func instanceof ConstantExpression && node.func.value === inSql)
            return this.add(this.nominateChildren(() => this.visit(node.args[0])));
        // Numeric casts (Signum lowers Convert here, in DbExpressionNominator.VisitUnary): Number(x)
        // → a floating type; toInt/toLong(x) over a boolean → an integer. A boolean is a value on
        // Postgres (`bool::integer`) but a predicate on SQL Server, so there it becomes CASE 1/0.
        // Building the node and re-visiting lets visitSqlCast / visitConditional nominate it.
        if (node.func instanceof ConstantExpression) {
            const arg = node.args[0];
            if (node.func.value === Number)
                return this.visit(new SqlCastExpression(LiteralType.number, arg, this.isPostgres ? "double precision" : "float"));
            if (node.func.value === toInt || node.func.value === toLong) {
                if (arg.type === LiteralType.boolean && !this.isPostgres)
                    return this.visit(new ConditionalExpression(arg,
                        new SqlConstantExpression(1, LiteralType.number), new SqlConstantExpression(0, LiteralType.number)));
                return this.visit(new SqlCastExpression(LiteralType.number, arg, node.func.value === toLong ? "bigint" : "integer"));
            }
        }
        if (node.func instanceof PropertyExpression) {
            const obj = node.func.object;
            // Decimal arithmetic (see server/decimalFunctions.ts) — STATIC `Decimal.add(a,b)` (receiver is
            // the captured Decimal class) OR INSTANCE `x.plus(y)` (receiver is a decimal-typed expression).
            // Both lower to the same SQL; the operands are the args (static) or receiver + args (instance).
            const isStaticDecimal = obj instanceof ConstantExpression && obj.value === Decimal;
            const receiver = isStaticDecimal ? undefined : this.visit(obj);
            const args = node.args.map(a => this.visit(a));
            if (isStaticDecimal || obj.type === LiteralType.decimal) {
                const lowered = this.decimalCall(node.func.propertyName, isStaticDecimal ? args : [receiver!, ...args]);
                if (lowered != null)
                    return this.visit(lowered);
                if (isStaticDecimal)
                    throw new Error(`Decimal.${node.func.propertyName} cannot be translated to SQL`);
                // an instance method that isn't a lowerable decimal op → fall through to the generic handler
            }
            const translated = this.hardCodedMethod(node.func.propertyName, receiver!, args);
            if (translated != null)
                return this.visit(translated); // nominate the lowered server expression
            throw new Error(`The method '${node.func.propertyName}' cannot be translated to SQL`);
        }
        throw new Error("Unexpected call reached the nominator: " + node.toString());
    }

    // Lower a decimal.js `Decimal` arithmetic call (static `Decimal.add(a,b)` or instance `a.plus(b)` —
    // both reach here as `operands`; see server/decimalFunctions.ts) to SQL, keyed by method name +
    // decimal.js alias. Binary ops become a BinaryExpression WRAPPED in a decimal cast — the cast both
    // forces the SQL result numeric (so `int op int` stays decimal, not integer) AND re-types the node
    // LiteralType.decimal (a bare BinaryExpression is always typed `number`), which is what makes a
    // projected column materialise back into a `Decimal`. Non-operator functions are scalar SQL functions
    // already typed decimal. Returns undefined for a name that isn't a lowerable decimal op.
    private decimalCall(name: string, operands: readonly Expression[]): Expression | undefined {
        const dec = LiteralType.decimal;
        // SQL Server's bare `decimal` is decimal(18, 0) — SCALE 0 — so the outer cast rounded every result
        // to a whole number (1993 / 100 → 20). Postgres' bare `numeric` is unbounded. decimal(38, 10): the
        // widest precision, ten fractional digits, and 28 integer ones.
        const numeric = this.isPostgres ? "numeric" : "decimal(38, 10)";
        const toNumeric = (e: Expression): Expression => new SqlCastExpression(dec, e, numeric);
        const arith = (kind: "+" | "-" | "*" | "/" | "%", left: Expression, right: Expression): Expression =>
            toNumeric(new BinaryExpression(kind, left, right));
        const [a, b] = operands;
        switch (name) {
            case "add": case "plus": return arith("+", a, b);
            case "sub": case "minus": return arith("-", a, b);
            case "mul": case "times": return arith("*", a, b);
            case "mod": case "modulo": return arith("%", a, b);
            // Cast the dividend to numeric FIRST so `int / int` is real (not integer) division.
            case "div": case "dividedBy": return arith("/", toNumeric(a), b);
            case "neg": case "negated": return arith("-", new SqlConstantExpression(0, dec), a);
            case "abs": case "absoluteValue": return this.sqlFunction(dec, "ABS", a);
            case "sqrt": case "squareRoot": return this.sqlFunction(dec, "SQRT", a);
            case "pow": case "toPower": return this.sqlFunction(dec, "POWER", a, b);
            case "floor": return this.sqlFunction(dec, "FLOOR", a);
            case "ceil": return this.sqlFunction(dec, "CEILING", a);
            case "round": return this.sqlFunction(dec, "ROUND", a, new SqlConstantExpression(0, LiteralType.number));
            case "trunc": return this.isPostgres
                ? this.sqlFunction(dec, "TRUNC", a)
                : this.sqlFunction(dec, "ROUND", a, new SqlConstantExpression(0, LiteralType.number), new SqlConstantExpression(1, LiteralType.number));
            case "sign": return this.sqlFunction(LiteralType.number, "SIGN", a);
            case "max": return this.sqlFunction(dec, "GREATEST", ...operands);
            case "min": return this.sqlFunction(dec, "LEAST", ...operands);
        }
        return undefined;
    }

    // The temporal kind a receiver's `from(...)` constructs, when the receiver is a captured
    // Temporal class — `Temporal.PlainDate` (a PropertyExpression off the captured Temporal
    // namespace) or the class captured directly. Otherwise undefined.
    private temporalCtorKind(source: Expression): TemporalKind | undefined {
        let ctor: unknown;
        if (source instanceof ConstantExpression)
            ctor = source.value;
        else if (source instanceof PropertyExpression && source.object instanceof ConstantExpression && source.object.value != null)
            ctor = (source.object.value as Record<string, unknown>)[source.propertyName];
        return ctor == null ? undefined : TEMPORAL_CTOR_KINDS.get(ctor);
    }

    // Translate a `Temporal.*.from({ … })` construction with a NON-constant component to a SQL
    // date-part constructor — MAKE_DATE / MAKE_TIMESTAMP / MAKE_TIME / MAKE_INTERVAL on Postgres,
    // DATEFROMPARTS / DATETIMEFROMPARTS / TIMEFROMPARTS on SQL Server (Signum's VisitNew per
    // DateTime / DateOnly / TimeOnly / TimeSpan). An all-constant construction never reaches here —
    // it folds to a date value; only a non-constant one (e.g. a column component) survives.
    private temporalConstructor(kind: TemporalKind, arg: Expression): Expression {
        if (!(arg instanceof ObjectExpression))
            throw new Error("A date/time constructor (Temporal.*.from(...)) requires an object literal argument");
        const props = arg.properties;
        const kindType = new TemporalType(kind === "date" ? "date" : kind === "dateTime" ? "dateTime" : "duration");
        const lit = (v: number) => new SqlConstantExpression(v, LiteralType.number);
        const numOf = (e: Expression | undefined): number | undefined =>
            (e instanceof ConstantExpression || e instanceof SqlConstantExpression) && typeof e.value === "number" ? e.value : undefined;
        // Each integer component: a constant → an inline literal; a non-constant (a column, e.g.
        // `EXTRACT(year …)`) → cast to integer on Postgres, where MAKE_* wants int (SQL Server's
        // DATEPART already yields int). Missing → 0.
        const comp = (name: string): Expression => {
            const e = props[name];
            if (e == null) return lit(0);
            const v = numOf(e);
            if (v != null) return lit(v);
            return this.isPostgres ? new SqlCastExpression(LiteralType.number, e, "integer") : e;
        };
        // Postgres MAKE_TIMESTAMP/MAKE_TIME take fractional (double) seconds: fold second + ms/1000
        // when both are constant (the usual case); a non-constant second passes through as-is.
        const pgSeconds = (secName: string, msName: string): Expression => {
            const s = numOf(props[secName]), ms = numOf(props[msName]);
            return s != null && ms != null ? lit(s + ms / 1000) : (props[secName] ?? lit(0));
        };
        const fn = (name: string, args: Expression[]) => new SqlFunctionExpression(kindType, undefined, name, args);

        switch (kind) {
            case "date":
                return this.isPostgres ? fn("MAKE_DATE", [comp("year"), comp("month"), comp("day")])
                    : fn("DATEFROMPARTS", [comp("year"), comp("month"), comp("day")]);
            case "dateTime":
                // SQL Server's DATETIMEFROMPARTS takes a separate integer milliseconds argument.
                return this.isPostgres
                    ? fn("MAKE_TIMESTAMP", [comp("year"), comp("month"), comp("day"), comp("hour"), comp("minute"), pgSeconds("second", "millisecond")])
                    : fn("DATETIMEFROMPARTS", [comp("year"), comp("month"), comp("day"), comp("hour"), comp("minute"), comp("second"), comp("millisecond")]);
            case "time":
                // TIMEFROMPARTS's scale (last arg) must be a literal, not a parameter.
                return this.isPostgres
                    ? fn("MAKE_TIME", [comp("hour"), comp("minute"), pgSeconds("second", "millisecond")])
                    : fn("TIMEFROMPARTS", [comp("hour"), comp("minute"), comp("second"), comp("millisecond"), lit(3)]);
            case "duration":
                // A TimeSpan/Duration up to a day maps to a SQL interval / time value.
                return this.isPostgres
                    ? fn("MAKE_INTERVAL", [lit(0), lit(0), lit(0), lit(0), comp("hours"), comp("minutes"), pgSeconds("seconds", "milliseconds")])
                    : fn("TIMEFROMPARTS", [comp("hours"), comp("minutes"), comp("seconds"), comp("milliseconds"), lit(3)]);
        }
    }

    // Port of DbExpressionNominator.HardCodedMethods. Cases are keyed
    // "<receiverType>.<method>" — Signum switches on `DeclaringType.TypeName() + "." +
    // MethodName` ("string.IndexOf"), so a method only matches on the right receiver
    // type (a number's `.toString()` won't hit `string.*`). The JS method names/
    // semantics differ from C# (substring takes an end index not a length; indexOf is
    // 0-based) but the emitted SQL is the same. Returns undefined for an unrecognised
    // receiver/method/arity (visitCall then throws).
    private hardCodedMethod(name: string, source: Expression, args: readonly Expression[]): Expression | undefined {
        // Date/time literal `Temporal.PlainDate.from({ … })` (Signum's `new DateTime(…)`,
        // handled in DbExpressionNominator.VisitNew) → a SQL date-part constructor.
        if (name === "from") {
            const kind = this.temporalCtorKind(source);
            if (kind != null)
                return this.temporalConstructor(kind, args[0]);
        }
        const ns = this.receiverNamespace(source);
        if (ns === "Math")
            return this.translateMath(name, args);
        if (ns === "dateTime" || ns === "date")
            return this.translateDateMethod(name, source, args);
        if (ns === "duration")
            return this.translateDurationMethod(name, source, args);
        // enum.toString() → a value→name CASE (Signum reads the enum's Name).
        if (name === "toString" && args.length === 0 && source.type instanceof EnumType)
            return this.enumToString(source, source.type);
        // value.toString() → a string CAST (Signum's int/decimal ToString). A string
        // receiver is already text. (Date/temporal ToString is handled above and is
        // still unsupported; entity/lite ToString is resolved earlier in the binder.)
        if (name === "toString" && args.length === 0)
            return source.type === LiteralType.string
                ? source
                : new SqlCastExpression(LiteralType.string, source, this.isPostgres ? "varchar" : "nvarchar(max)");
        // Postgres full-text search operators on the query-only tsvector / tsquery types.
        if (ns === "tsvector")
            return this.translateTsVectorMethod(name, source, args);
        if (ns === "tsquery")
            return this.translateTsQueryMethod(name, source, args);
        if (ns !== "string")
            return undefined;
        switch (`${ns}.${name}`) {
            // Postgres full-text query builders on a string (Signum's TsVectorExtensions): the
            // one-arg overload passes a language config first (`to_tsquery('english', value)`).
            case "string.toTsVector":
                return this.tsFullTextBuilder("to_tsvector", new TsVectorType(), source, args);
            case "string.toTsQuery":
                return this.tsFullTextBuilder("to_tsquery", new TsQueryType(), source, args);
            case "string.toTsQuery_Plain":
                return this.tsFullTextBuilder("plainto_tsquery", new TsQueryType(), source, args);
            case "string.toTsQuery_Phrase":
                return this.tsFullTextBuilder("phraseto_tsquery", new TsQueryType(), source, args);
            case "string.toTsQuery_WebSearch":
                return this.tsFullTextBuilder("websearch_to_tsquery", new TsQueryType(), source, args);
            case "string.includes":
                return args.length === 1 ? this.translateStringSearch("contains", source, args[0]) : undefined;
            case "string.startsWith":
                return args.length === 1 ? this.translateStringSearch("startsWith", source, args[0]) : undefined;
            case "string.endsWith":
                return args.length === 1 ? this.translateStringSearch("endsWith", source, args[0]) : undefined;
            // Signum's StringExtensions.Like: the pattern is a raw SQL LIKE string
            // (its own % / _ wildcards), passed through verbatim.
            case "string.like":
                return args.length === 1 ? new LikeExpression(source, args[0]) : undefined;
            case "string.indexOf":
                return this.translateIndexOf(source, args);
            case "string.toLowerCase":
                return this.sqlFunction(LiteralType.string, this.isPostgres ? "lower" : "LOWER", source);
            case "string.toUpperCase":
                return this.sqlFunction(LiteralType.string, this.isPostgres ? "upper" : "UPPER", source);
            case "string.trimStart":
                return args.length === 0 ? this.sqlFunction(LiteralType.string, this.isPostgres ? "ltrim" : "LTRIM", source) : undefined;
            case "string.trimEnd":
                return args.length === 0 ? this.sqlFunction(LiteralType.string, this.isPostgres ? "rtrim" : "RTRIM", source) : undefined;
            case "string.trim":
                if (args.length !== 0)
                    return undefined;
                return this.isPostgres
                    ? this.sqlFunction(LiteralType.string, "trim", source)
                    : this.sqlFunction(LiteralType.string, "LTRIM", this.sqlFunction(LiteralType.string, "RTRIM", source));
            case "string.substring":
                return this.translateSubstring(source, args);
            // StringExtensions.Start/End/Reverse/Replicate — `LEFT`/`RIGHT`/`REVERSE`/
            // `REPLICATE` (Postgres `left`/`right`/`reverse`/`repeat`).
            case "string.start":
                return args.length === 1 ? this.sqlFunction(LiteralType.string, this.isPostgres ? "left" : "LEFT", source, this.asSqlLiteral(args[0])) : undefined;
            case "string.end":
                return args.length === 1 ? this.sqlFunction(LiteralType.string, this.isPostgres ? "right" : "RIGHT", source, this.asSqlLiteral(args[0])) : undefined;
            case "string.reverse":
                return args.length === 0 ? this.sqlFunction(LiteralType.string, this.isPostgres ? "reverse" : "REVERSE", source) : undefined;
            case "string.replicate":
                return args.length === 1 ? this.sqlFunction(LiteralType.string, this.isPostgres ? "repeat" : "REPLICATE", source, this.asSqlLiteral(args[0])) : undefined;
            // Signum's string.Replace, which replaces EVERY occurrence: so `replaceAll`, never JS's
            // first-match `replace`.
            case "string.replaceAll":
                return args.length === 2 ? this.sqlFunction(LiteralType.string, this.isPostgres ? "replace" : "REPLACE", source, args[0], args[1]) : undefined;
            // StringExtensions.Before/After/BeforeLast/AfterLast + Try* — all lower the
            // same way (Signum's TryBeforeAfter): in SQL the non-Try variants also yield
            // NULL when the separator is absent.
            case "string.before":
            case "string.tryBefore":
                return args.length === 1 ? this.tryBeforeAfter("before", source, args[0]) : undefined;
            case "string.after":
            case "string.tryAfter":
                return args.length === 1 ? this.tryBeforeAfter("after", source, args[0]) : undefined;
            case "string.beforeLast":
            case "string.tryBeforeLast":
                return args.length === 1 ? this.tryBeforeAfter("beforeLast", source, args[0]) : undefined;
            case "string.afterLast":
            case "string.tryAfterLast":
                return args.length === 1 ? this.tryBeforeAfter("afterLast", source, args[0]) : undefined;
            // StringExtensions.Etc(max[, etcString]): truncate to `max` chars, appending
            // `etcString` (default "(…)") when longer — `str.Length > max ? str.Start(max -
            // etcString.Length) + etcString : str`. Lowered to a CASE so the concat stays
            // server-side; Start → LEFT/left, Length → LEN/length.
            case "string.etc": {
                if (args.length < 1 || args.length > 2)
                    return undefined;
                // Signum's TryEtc: Etc truncates a value for display (a SELECT), but under
                // IsFullNominateOrAggresive (a WHERE / predicate / order-by / group key) it is a
                // NO-OP so the expression matches the FULL string — a column can show truncated
                // text yet a filter/group over `Etc(n)` still uses the whole value.
                if (this.isFullNominateOrAggresive)
                    return source;
                const len = (e: Expression) => this.sqlFunction(LiteralType.number, this.isPostgres ? "length" : "LEN", e);
                const max = this.asSqlLiteral(args[0]);
                const etc = args.length === 2 ? args[1] : new SqlConstantExpression("(…)", LiteralType.string);
                const truncated = new BinaryExpression("+",
                    this.sqlFunction(LiteralType.string, this.isPostgres ? "left" : "LEFT",
                        source, new BinaryExpression("-", max, len(etc))),
                    etc);
                return new CaseExpression([new When(new BinaryExpression(">", len(source), max), truncated)], source);
            }
            default:
                return undefined;
        }
    }

    // Port of DbExpressionNominator's `Math.*` cases. JS `Math` is the receiver
    // (a captured constant), so the SQL is built from the args, not `source`. Each
    // result is double/number. Function names diverge per dialect (ATN2 vs atan2,
    // LOG/LOG10 vs ln/log, ROUND(x,0,1) vs trunc, …).
    private translateMath(name: string, rawArgs: readonly Expression[]): Expression | undefined {
        const n = LiteralType.number;
        const args = rawArgs.map(a => this.asSqlLiteral(a));
        const fn = (ss: string, pg: string = ss) => this.sqlFunction(n, this.isPostgres ? pg : ss, ...args);
        switch (name) {
            case "sign": return fn("SIGN", "sign");
            case "abs": return fn("ABS", "abs");
            case "sin": return fn("SIN", "sin");
            case "asin": return fn("ASIN", "asin");
            case "cos": return fn("COS", "cos");
            case "acos": return fn("ACOS", "acos");
            case "tan": return fn("TAN", "tan");
            case "atan": return fn("ATAN", "atan");
            case "atan2": return fn("ATN2", "atan2");
            case "pow": return fn("POWER", "power");
            case "sqrt": return fn("SQRT", "sqrt");
            case "exp": return fn("EXP", "exp");
            case "floor": return fn("FLOOR", "floor");
            case "ceil": return fn("CEILING", "ceiling");
            case "log": return args.length === 1 ? fn("LOG", "ln") : undefined;   // natural log
            case "log10": return fn("LOG10", "log");                              // base-10 (Postgres log() is base 10)
            // SQL Server ROUND needs an explicit length. Postgres `round(numeric, int)`
            // exists but NOT `round(double precision, int)`, so for a 1-arg round we use
            // the 1-arg `round(double precision)` overload (the value here is double).
            case "round": return this.isPostgres
                ? this.sqlFunction(n, "round", ...args)
                : this.sqlFunction(n, "ROUND", ...args, ...(args.length === 1 ? [new SqlConstantExpression(0, n)] : []));
            case "trunc": return this.isPostgres
                ? this.sqlFunction(n, "trunc", ...args)
                : this.sqlFunction(n, "ROUND", ...args, new SqlConstantExpression(0, n), new SqlConstantExpression(1, n));
            default: return undefined;
        }
    }

    // `enum.toString()` → CASE WHEN col = <value> THEN '<name>' … END, from the
    // enum's members (Signum reads the enum-table Name; altea inlines the mapping).
    // `source` is a pure column read, so repeating it in each WHEN is safe.
    private enumToString(source: Expression, type: EnumType): Expression {
        const whens = enumEntityMembers(type.enumObject).map(m => new When(
            new BinaryExpression("==", source, new SqlConstantExpression(m.id, LiteralType.number)),
            new SqlConstantExpression(m.name, LiteralType.string)));
        return new CaseExpression(whens, new SqlConstantExpression(null, LiteralType.null));
    }

    // Date/time methods (port of DbExpressionNominator's DateTime/DateOnly cases).
    // `source` and `args` are already visited/translated. The truncation helpers
    // preserve the receiver's temporal kind; the diff/convert helpers return number
    // / a cast.
    private translateDateMethod(name: string, source: Expression, args: readonly Expression[]): Expression | undefined {
        switch (name) {
            case "toShortDateString": return args.length === 0 ? this.shortDateString(source) : undefined;
            case "quarter": return this.datePartFn("quarter", "quarter", source);
            // ISO-8601 week, so the two dialects and the in-memory body all answer the same number:
            // Postgres `week` already is ISO, SQL Server's plain `week` is not (week 1 holds Jan 1 and
            // weeks start on Sunday) — `iso_week` is.
            case "weekNumber": return this.datePartFn("iso_week", "week", source);
            // Truncation / "start of" (Signum's TrySqlStartOf): date_trunc on Postgres,
            // DATEADD(part, DATEDIFF(part, 0, x), 0) on SQL Server. Keeps the kind. The optional
            // argument is the STEP (`truncHours(6)` → 12:00), which buckets instead of truncating.
            case "yearStart": return this.dateTrunc("year", source);
            case "quarterStart": return this.dateTrunc("quarter", source);
            case "monthStart": return this.dateTrunc("month", source);
            case "weekStart": return this.dateTrunc("week", source);
            case "truncHours": return this.dateTruncStep("hour", source, args);
            case "truncMinutes": return this.dateTruncStep("minute", source, args);
            case "truncSeconds": return this.dateTruncStep("second", source, args);
            case "truncMilliseconds": return this.dateTruncStep("millisecond", source, args);
            // Convert (Signum's TrySqlCast): datetime→date / date→datetime.
            case "toPlainDate": return this.castTemporal("date", source, "date", "date");
            case "toPlainDateTime": return this.castTemporal("dateTime", source, "datetime2", "timestamp");
            // Whole-unit difference (Signum's TryDatePartTo).
            case "daysTo": return args.length === 1 ? this.datePartTo("day", source, args[0]) : undefined;
            case "monthsTo": return args.length === 1 ? this.datePartTo("month", source, args[0]) : undefined;
            case "yearsTo": return args.length === 1 ? this.datePartTo("year", source, args[0]) : undefined;
            // Temporal.add(duration) → DATEADD (SQL Server) / date + interval (Postgres).
            case "add": return args.length === 1 ? this.dateAdd(source, args[0]) : undefined;
            // Temporal.since(other) / .until(other) → a lazy difference marker consumed by
            // duration.total(unit). They are exact mirrors — `a.since(b)` is `a - b` and `a.until(b)` is
            // `b - a` — so the ONLY difference is which operand is the marker's start. `until` was
            // unhandled (it failed even earlier than the nominator, on the missing `dateTime.until`
            // result type in expressions.ts), which is why `CaseActivityEntity.durationRealTime()` could
            // not lower despite being declared `@quoted`.
            case "since": return this.differenceMarker(args, args[0]!, source);
            case "until": return this.differenceMarker(args, source, args[0]!);
            default: return undefined;
        }
    }

    // Duration methods. `total(unit)` answers a number of `unit`s from EITHER shape a Duration reaches
    // here in:
    //
    //  * a since()/until() DIFFERENCE, carried as the TIMESPAN_MARKER — the port of Signum's
    //    TrySqlDifference, which likewise walks the expression looking for a subtraction;
    //  * a STORED Duration column, which is a `time` on both providers (see dbType) and therefore an
    //    elapsed time measured from midnight. Signum gives up here (TrySqlDifference finds no subtraction
    //    and returns null), so its own `TimeSpan.TotalMinutes` over a stored column does not translate —
    //    but midnight IS the implied operand, and naming it makes the whole TimeSpanProperties token
    //    family (TotalDays … TotalMilliseconds, and Days) work over exactly the columns that carry one.
    //
    // Both shapes then take the SAME path, so the unit table, the finer DATEDIFF part and the refusal of
    // the calendar units are shared. CAST(DATEDIFF_BIG(finer part, start, end) AS float)/divisor on SQL
    // Server, EXTRACT(EPOCH …)/divisor on Postgres. Why the part asked of DATEDIFF is finer than the
    // requested unit, and why the coarse units are refused, is on TOTAL_UNITS.
    //
    // Everything that cannot lower THROWS here rather than returning undefined. Undefined meant "not
    // translatable" and surfaced two frames up as `The method 'total' cannot be translated to SQL` —
    // which names neither the unit nor the operands, and reads like a missing feature even when the real
    // cause is a typo in a unit name. visitCall throws on undefined anyway, so nothing that used to work
    // is refused; only the message changes.
    private translateDurationMethod(name: string, source: Expression, args: readonly Expression[]): Expression | undefined {
        if (name !== "total")
            throw new Error(`Duration.${name}() cannot be translated to SQL. The only translatable Duration method is ` +
                `total(unit), over a since()/until() difference between two dates or a stored Duration column.`);
        if (args.length !== 1)
            throw new Error(`Duration.total() needs exactly one argument — total("minutes") or total({ unit: "minutes" }).`);
        const span = this.durationOperands(source);
        if (span == null)
            throw new Error(`Duration.total(…) can only be translated over a since()/until() difference between two ` +
                `dates or over a stored Duration column (a \`time\`); '${source}' is neither.`);
        const [start, end] = span;
        const where = `(the difference ${end} - ${start})`;
        const unit = durationUnit(args[0]!);
        if (unit == null)
            throw new Error(`Duration.total(…) ${where} needs a CONSTANT unit — total("minutes") or ` +
                `total({ unit: "minutes" }). A unit computed at query time cannot be translated to SQL.`);
        const u = TOTAL_UNITS[unit];
        if (u == null)
            throw new Error(`Duration.total({ unit: "${unit}" }) ${where} cannot be translated to SQL. ` +
                `The translatable units are ${Object.keys(TOTAL_UNITS).join(", ")} (Signum's TrySqlDifference accepts ` +
                `the same five, singular or plural).` +
                (DIFF_UNITS[unit] != null
                    ? ` '${unit}' is a CALENDAR unit: Postgres would divide elapsed seconds by an average ${unit.replace(/s$/, "")}` +
                      ` while SQL Server counts calendar boundaries, so the two providers would disagree by design.` +
                      ` Total a smaller unit, or use daysTo/monthsTo/yearsTo for a whole-unit count.`
                    : ""));
        if (!this.isPostgres) {
            // DATEDIFF_BIG, not DATEDIFF: DATEDIFF returns `int`, which overflows at ~24.8 days of
            // milliseconds (and ~68 years of seconds) — the finer part this function asks for is exactly
            // what makes that reachable. Signum gates it on Connector.SupportsDateDifBig (SQL Server
            // 2016+); altea emits it unconditionally because this file already emits DATETRUNC, which is
            // SQL Server 2022+, so the floor is well above 2016 and a capability flag would be a probe
            // whose answer is fixed.
            //
            // The CAST to float does two jobs: it stops SQL Server doing INTEGER division by the divisor
            // below (`DATEDIFF_BIG(second, …) / 60` would truncate 90 s to 1 minute), and it keeps the
            // column a float rather than a bigint, which the driver may hand back as a string. Signum
            // instead multiplies by a pre-divided double constant (`* 0.000694`), which its formatter
            // prints to six decimals — this divides by the exact integer instead, so a day total is not
            // 0.07% short.
            const diff = this.sqlFunction(LiteralType.number, "DATEDIFF_BIG", new SqlLiteralExpression(u.datePart), start, end);
            const asFloat = new SqlCastExpression(LiteralType.number, diff, "float");
            return u.divisor === 1 ? asFloat : new BinaryExpression("/", asFloat, new SqlConstantExpression(u.divisor, LiteralType.number));
        }
        // Postgres: seconds between the two, divided into the requested unit. EXTRACT(EPOCH …) is already
        // elapsed time (not a boundary count), so it takes the requested unit's own length directly.
        const epoch = this.sqlFunction(LiteralType.number, "EXTRACT", new SqlLiteralExpression("EPOCH"), new BinaryExpression("-", end, start));
        return new BinaryExpression("/", epoch, new SqlConstantExpression(u.seconds, LiteralType.number));
    }

    // Temporal.add({ days, hours, … }) → chained DATEADD (SQL Server) / `+ N * interval '1 unit'`
    // (Postgres). The argument is a constant Duration-like object.
    private dateAdd(source: Expression, arg: Expression): Expression | undefined {
        if (!(arg instanceof ConstantExpression) || arg.value == null || typeof arg.value !== "object")
            return undefined;
        const isDate = source.type instanceof TemporalType && source.type.kind === "date";
        const pgType = isDate ? "date" : "timestamp";
        let acc = source;
        for (const [unit, amount] of Object.entries(arg.value as Record<string, number>)) {
            const part = DIFF_UNITS[unit];
            if (part == null || typeof amount !== "number")
                return undefined;
            const amt = new SqlConstantExpression(amount, LiteralType.number);
            if (this.isPostgres) {
                // Cast the (date + interval) back to the source temporal type so a following
                // .since() still sees a date/timestamp.
                const interval = new BinaryExpression("*", amt, new SqlLiteralExpression(`INTERVAL '1 ${part.ss}'`));
                acc = new SqlCastExpression(source.type, new BinaryExpression("+", acc, interval), pgType);
            } else {
                acc = this.sqlFunction(source.type, "DATEADD", new SqlLiteralExpression(part.ss), amt, acc);
            }
        }
        return acc;
    }

    // since(other, options?) / until(other, options?) → the difference marker, after checking the
    // optional second argument.
    //
    // Temporal's options object is accepted but only for `largestUnit`, which decides how the returned
    // Duration is BALANCED into components and therefore cannot change what `.total()` answers —
    // `CaseActivityEntity.durationRealTime()` passes `{ largestUnit: "minute" }` and means nothing by it.
    // `smallestUnit` / `roundingIncrement` / `roundingMode` DO change the result (they round the
    // difference), and `relativeTo` anchors calendar arithmetic; none has a SQL counterpart, so they are
    // refused rather than silently dropped — dropping one would answer a different number than the same
    // body run in memory.
    private differenceMarker(args: readonly Expression[], start: Expression, end: Expression): Expression | undefined {
        if (args.length === 2) {
            const keys = optionKeys(args[1]!);
            if (keys == null || keys.some(k => k !== "largestUnit"))
                throw new Error(`since()/until() can only be translated to SQL with no options, or with { largestUnit } ` +
                    `alone — it decides how the Duration is balanced into components, which cannot change what total() ` +
                    `answers. ${keys == null ? "A non-constant options object" : `'${keys.filter(k => k !== "largestUnit").join("', '")}'`} ` +
                    `would change the result and has no SQL counterpart.`);
        } else if (args.length !== 1) {
            return undefined;
        }
        return this.timeSpanMarker(start, end);
    }

    // The since()/until() difference marker: a SqlFunctionExpression that merely carries (start, end)
    // until duration.total(unit) turns it into a real DATEDIFF. Never formatted directly.
    private timeSpanMarker(start: Expression, end: Expression): Expression {
        return new SqlFunctionExpression(new TemporalType("duration"), undefined, TIMESPAN_MARKER, [start, end]);
    }

    // The (start, end) a `total()` measures between. A since()/until() marker carries both; a STORED
    // Duration column is a `time` on both providers, i.e. an elapsed time whose other operand is
    // midnight — so midnight is named here, as the literal each dialect reads as a `time`.
    private durationOperands(source: Expression): readonly [Expression, Expression] | undefined {
        if (source instanceof SqlFunctionExpression && source.sqlFunction === TIMESPAN_MARKER)
            return [source.arguments[0]!, source.arguments[1]!];
        if (source.type instanceof TemporalType && source.type.kind === "duration")
            return [new SqlLiteralExpression(this.isPostgres ? "TIME '00:00:00'" : "CAST('00:00:00' AS time)", new TemporalType("duration")), source];
        return undefined;
    }

    // date_trunc('part', x) (Postgres) / DATETRUNC(part, x) (SQL Server 2022+). The
    // older DATEADD(part, DATEDIFF(part, 0, x), 0) fallback overflows int for fine
    // parts (seconds since 1900 > 2^31), so DATETRUNC is used instead. The result has
    // the receiver's temporal type.
    private dateTrunc(part: string, source: Expression): Expression {
        return this.isPostgres
            ? this.sqlFunction(source.type, "date_trunc", new SqlLiteralExpression(`'${part}'`), source)
            : this.sqlFunction(source.type, "DATETRUNC", new SqlLiteralExpression(part), source);
    }

    // `truncHours(6)` — Signum's STEPPED DatePartStartToken, which buckets the part into multiples of
    // `step` (13:45 → 12:00). No argument is plain truncation, so it falls through to dateTrunc above.
    //
    // The shape is "truncate the part, then shift back by the part's remainder", which both dialects
    // express directly. It deliberately does NOT follow Signum's, which on SQL Server counts the part
    // from year 0 (`DATEADD(part, DATEDIFF(part, 0, x) / step * step, 0)` — `int`, so a millisecond step
    // overflows) and on PostgreSQL drops the step entirely and answers the UNSTEPPED truncation, i.e.
    // the two providers disagree there by construction.
    //
    // Postgres needs the FLOOR: `EXTRACT(second …)` carries the fraction (12.789) and `EXTRACT(millisecond
    // …)` is the whole sub-minute in milliseconds (12789), where SQL Server's DATEPART is the integer
    // component. FLOOR fixes the first; the second is harmless here because every step Signum offers
    // divides 1000, so the extra whole seconds cancel in the modulo.
    private dateTruncStep(part: string, source: Expression, args: readonly Expression[]): Expression | undefined {
        if (args.length === 0)
            return this.dateTrunc(part, source);
        const step = args[0] instanceof ConstantExpression ? (args[0] as ConstantExpression).value : undefined;
        if (typeof step !== "number")
            throw new Error(`The step of a trunc…(step) must be a CONSTANT number — '${args[0]}' cannot be translated to SQL.`);

        const truncated = this.dateTrunc(part, source);
        const raw = this.datePartFn(part, part, source);
        const whole = this.isPostgres ? this.sqlFunction(LiteralType.number, "FLOOR", raw) : raw;
        const remainder = new BinaryExpression("%", whole, new SqlConstantExpression(step, LiteralType.number));
        if (this.isPostgres)
            return new BinaryExpression("-", truncated,
                new BinaryExpression("*", new SqlCastExpression(LiteralType.number, remainder, "int"), new SqlLiteralExpression(`INTERVAL '1 ${part}'`)));
        return this.sqlFunction(source.type, "DATEADD", new SqlLiteralExpression(part),
            new BinaryExpression("-", new SqlConstantExpression(0, LiteralType.number), remainder), truncated);
    }

    // CAST(x AS <type>) — the temporal conversions (Signum's TrySqlCast / TrySqlDate).
    private castTemporal(kind: "dateTime" | "date" | "duration", source: Expression, sqlServerType: string, postgresType: string): Expression {
        return new SqlCastExpression(new TemporalType(kind), source, this.isPostgres ? postgresType : sqlServerType);
    }

    // Whole-unit count between two dates (Signum's TryDatePartTo). SQL Server uses a
    // DATEDIFF with a CASE correction (DATEDIFF over-counts boundary crossings);
    // Postgres uses date subtraction (days) / age() (months, years).
    private datePartTo(unit: "day" | "month" | "year", start: Expression, end: Expression): Expression {
        if (!this.isPostgres) {
            const diff = () => this.sqlFunction(LiteralType.number, "DATEDIFF", new SqlLiteralExpression(unit), start, end);
            const added = this.sqlFunction(start.type, "DATEADD", new SqlLiteralExpression(unit), diff(), start);
            return new CaseExpression(
                [new When(new BinaryExpression(">", added, end), new BinaryExpression("-", diff(), new SqlConstantExpression(1, LiteralType.number)))],
                diff());
        }
        // Postgres
        if (unit === "day") {
            const minus = new BinaryExpression("-", end, start);
            // date - date yields an integer day count; timestamp - timestamp an interval.
            return start.type instanceof TemporalType && start.type.kind === "date"
                ? minus
                : this.extract("day", minus);
        }
        const age = this.sqlFunction(new TemporalType("duration"), "age", start, end);
        if (unit === "year")
            return this.extract("year", age);
        // months: Signum's EXTRACT(year FROM age) + EXTRACT(month FROM age) * 12
        return new BinaryExpression("+", this.extract("year", age),
            new BinaryExpression("*", this.extract("month", age), new SqlConstantExpression(12, LiteralType.number)));
    }

    // Postgres EXTRACT(<part> from x) → number (Signum's GetDatePart on Postgres). The
    // formatter special-cases the EXTRACT function name to render `<part> from <source>`.
    private extract(part: string, source: Expression): Expression {
        return this.sqlFunction(LiteralType.number, "EXTRACT", new SqlLiteralExpression(part), source);
    }

    // DATEPART(<kw>, x) on SQL Server; EXTRACT(<kw> from x) on Postgres → number.
    // Signum's GetFormatToString(m, "d"): SQL Server's FORMAT takes the .NET format and culture as they are;
    // Postgres' to_char needs the culture's pattern spelled out (DD.MM.YYYY), read off Intl. The culture is
    // the one the query is translated in, as in Signum (CultureInfo.CurrentCulture).
    private shortDateString(source: Expression): SqlFunctionExpression {
        const culture = CultureInfo.currentCulture();
        if (!this.isPostgres)
            return this.sqlFunction(LiteralType.string, "FORMAT", source,
                new SqlConstantExpression("d", LiteralType.string), new SqlConstantExpression(culture, LiteralType.string));
        const pattern = shortDateFormat(culture).formatToParts(new Date(2000, 0, 2))
            .map(p => p.type === "day" ? "DD" : p.type === "month" ? "MM" : p.type === "year" ? "YYYY" : p.value)
            .join("");
        return this.sqlFunction(LiteralType.string, "to_char", source, new SqlConstantExpression(pattern, LiteralType.string));
    }

    private datePartFn(ss: string, pg: string, source: Expression): SqlFunctionExpression {
        return this.isPostgres
            ? this.sqlFunction(LiteralType.number, "EXTRACT", new SqlLiteralExpression(pg), source)
            : this.sqlFunction(LiteralType.number, "DATEPART", new SqlLiteralExpression(ss), source);
    }

    // The receiver type name a method's `<type>.<method>` key is qualified with
    // (Signum's `DeclaringType.TypeName()`). A null (unresolved) receiver type is
    // treated as string. `Math` is recognised by its captured constant value; a
    // temporal receiver by its TemporalType.
    private receiverNamespace(source: Expression): string | undefined {
        if (source instanceof ConstantExpression && source.value === Math)
            return "Math";
        if (source.type instanceof TemporalType)
            return source.type.kind;
        if (source.type instanceof TsVectorType)
            return "tsvector";
        if (source.type instanceof TsQueryType)
            return "tsquery";
        if (source.type === LiteralType.string || source.type === LiteralType.null)
            return "string";
        return undefined;
    }

    private sqlFunction(type: RuntimeType, fn: string, ...args: Expression[]): SqlFunctionExpression {
        return new SqlFunctionExpression(type, undefined, fn, args);
    }

    // A Postgres full-text builder over a string receiver (Signum's TsVectorExtensions
    // to_tsvector / *_tsquery): `fn(value)`, or `fn(langConfig, value)` when a language-config
    // argument is supplied. Returns the given tsvector / tsquery type.
    private tsFullTextBuilder(fn: string, type: RuntimeType, source: Expression, args: readonly Expression[]): Expression | undefined {
        if (args.length === 0)
            return this.sqlFunction(type, fn, source);
        if (args.length === 1)
            return this.sqlFunction(type, fn, args[0], source);
        return undefined;
    }

    // `tsvector.matches(q)` → `tsvector @@ tsquery` (boolean); `.rank(q)` / `.rankCoverDensity(q)`
    // → ts_rank / ts_rank_cd (Signum's Matches / Rank / RankCoverDensity).
    private translateTsVectorMethod(name: string, source: Expression, args: readonly Expression[]): Expression | undefined {
        switch (name) {
            case "matches":
                return args.length === 1 ? this.sqlFunction(LiteralType.boolean, "@@", source, args[0]) : undefined;
            case "rank":
                return args.length === 1 ? this.sqlFunction(LiteralType.number, "ts_rank", source, args[0]) : undefined;
            case "rankCoverDensity":
                return args.length === 1 ? this.sqlFunction(LiteralType.number, "ts_rank_cd", source, args[0]) : undefined;
            default:
                return undefined;
        }
    }

    // `tsquery.and(b)` / `.or(b)` → the Postgres tsquery `&&` / `||` operators (Signum's And / Or).
    private translateTsQueryMethod(name: string, source: Expression, args: readonly Expression[]): Expression | undefined {
        switch (name) {
            case "and":
                return args.length === 1 ? this.sqlFunction(new TsQueryType(), "&&", source, args[0]) : undefined;
            case "or":
                return args.length === 1 ? this.sqlFunction(new TsQueryType(), "||", source, args[0]) : undefined;
            default:
                return undefined;
        }
    }

    // `str.contains/startsWith/endsWith(value)` → Signum's TryCharIndex (it never builds a LIKE
    // pattern here — the explicit `.like(pattern)` is the LIKE path). A CHARINDEX/strpos of the
    // (literal) value compared to a position: contains → position >= 1, startsWith → = 1,
    // endsWith → = 1 over the reversed string and value. SQL Server CHARINDEX(needle, haystack);
    // Postgres strpos(haystack, needle). Works uniformly for a constant OR a column search value.
    private translateStringSearch(kind: "contains" | "startsWith" | "endsWith", source: Expression, value: Expression): Expression {
        const charIndex = (needle: Expression, haystack: Expression) => this.isPostgres
            ? this.sqlFunction(LiteralType.number, "strpos", haystack, needle)
            : this.sqlFunction(LiteralType.number, "CHARINDEX", needle, haystack);
        const reverse = (e: Expression) => this.sqlFunction(LiteralType.string, this.isPostgres ? "reverse" : "REVERSE", e);
        const one = new SqlConstantExpression(1, LiteralType.number);
        if (kind === "contains")
            return new BinaryExpression(">=", charIndex(value, source), one);
        if (kind === "startsWith")
            return new BinaryExpression("==", charIndex(value, source), one);
        return new BinaryExpression("==", charIndex(reverse(value), reverse(source)), one);
    }

    // `str.indexOf(value[, startIndex])` → 0-based position. SQL search functions are
    // 1-based, so subtract 1. SQL Server CHARINDEX(needle, haystack[, start]); Postgres
    // strpos(haystack, needle) (no start-index overload — Signum throws there too).
    private translateIndexOf(source: Expression, args: readonly Expression[]): Expression {
        const value = args[0];
        let charIndex: SqlFunctionExpression;
        if (this.isPostgres) {
            if (args.length > 1)
                throw new Error("string.indexOf with a startIndex is not supported on Postgres");
            charIndex = this.sqlFunction(LiteralType.number, "strpos", source, value);
        } else {
            charIndex = args.length > 1
                ? this.sqlFunction(LiteralType.number, "CHARINDEX", value, source, this.plusOne(args[1]))
                : this.sqlFunction(LiteralType.number, "CHARINDEX", value, source);
        }
        return new BinaryExpression("-", charIndex, new SqlConstantExpression(1, LiteralType.number));
    }

    // `str.substring(start[, end])` → SUBSTRING(str, start+1, end-start) / substr(…).
    // The JS↔C# impedance: JS takes an end index, C# a length, so we compute
    // `end - start`. Without an end, SQL Server needs an explicit large length;
    // Postgres' substr omits it. Numeric offsets become inline SqlConstants so the
    // arithmetic doesn't produce two bare params (Postgres `unknown <op> unknown`).
    private translateSubstring(source: Expression, args: readonly Expression[]): Expression {
        const arg0 = this.asSqlLiteral(args[0]);
        const start = this.plusOne(arg0);
        const length = args.length > 1
            ? new BinaryExpression("-", this.asSqlLiteral(args[1]), arg0)
            : undefined;
        if (this.isPostgres)
            return length == null
                ? this.sqlFunction(LiteralType.string, "substr", source, start)
                : this.sqlFunction(LiteralType.string, "substr", source, start, length);
        return this.sqlFunction(LiteralType.string, "SUBSTRING", source, start,
            length ?? new SqlConstantExpression(2147483647, LiteralType.number));
    }

    private plusOne(e: Expression): Expression {
        return new BinaryExpression("+", e, new SqlConstantExpression(1, LiteralType.number));
    }

    // StringExtensions.Before/After/BeforeLast/AfterLast — the substring before/after the
    // first (or last) occurrence of a separator. Port of Signum's TryBeforeAfter: the value
    // is a LEFT/RIGHT sliced at the separator position (SQL Server CHARINDEX(needle, haystack)
    // / Postgres strpos(haystack, needle); both 1-based, 0 when absent), wrapped in a CASE that
    // returns NULL when the separator isn't found — so the non-Try variants behave like Try* in
    // SQL. A one-char separator skips the `- (sepLen - 1)` correction (Signum's IsOneLength).
    private tryBeforeAfter(op: "before" | "after" | "beforeLast" | "afterLast", source: Expression, sep: Expression): Expression {
        const num = LiteralType.number;
        const str = LiteralType.string;
        const lit = (v: number) => new SqlConstantExpression(v, num);
        const sub = (a: Expression, b: Expression) => new BinaryExpression("-", a, b);
        const len = (e: Expression) => this.sqlFunction(num, this.isPostgres ? "length" : "LEN", e);
        const left = (s: Expression, n: Expression) => this.sqlFunction(str, this.isPostgres ? "left" : "LEFT", s, n);
        const right = (s: Expression, n: Expression) => this.sqlFunction(str, this.isPostgres ? "right" : "RIGHT", s, n);
        const reverse = (e: Expression) => this.sqlFunction(str, this.isPostgres ? "reverse" : "REVERSE", e);
        // position of `needle` in `haystack` — the two dialects flip the argument order.
        const charIndex = (needle: Expression, haystack: Expression) => this.isPostgres
            ? this.sqlFunction(num, "strpos", haystack, needle)
            : this.sqlFunction(num, "CHARINDEX", needle, haystack);

        const constSep = sep instanceof ConstantExpression && typeof sep.value === "string" ? sep.value : undefined;
        const isOneLength = constSep != null && constSep.length === 1;
        const sepLen = (): Expression => constSep != null ? lit(constSep.length) : len(sep);
        const reverseSep = (): Expression => constSep != null
            ? new SqlConstantExpression([...constSep].reverse().join(""), str)
            : reverse(sep);

        // The length of the tail after a separator at `index` (After / BeforeLast).
        const tailLen = (index: Expression) => isOneLength
            ? sub(len(source), index)
            : sub(sub(len(source), index), sub(sepLen(), lit(1)));

        let value: Expression;
        switch (op) {
            case "before":
                value = left(source, sub(charIndex(sep, source), lit(1)));
                break;
            case "after":
                value = right(source, tailLen(charIndex(sep, source)));
                break;
            case "beforeLast":
                value = left(source, tailLen(charIndex(reverseSep(), reverse(source))));
                break;
            case "afterLast":
                value = right(source, sub(charIndex(reverseSep(), reverse(source)), lit(1)));
                break;
        }

        // NULL when the separator is absent (a forward CHARINDEX/strpos of 0), else the slice.
        return new CaseExpression(
            [new When(new BinaryExpression("==", charIndex(sep, source), lit(0)), new SqlConstantExpression(null, str))],
            value);
    }

    // A captured numeric literal becomes an inline SqlConstant so arithmetic over it
    // doesn't produce two bare parameters (Postgres rejects `unknown <op> unknown`).
    private asSqlLiteral(e: Expression): Expression {
        return e instanceof ConstantExpression && typeof e.value === "number"
            ? new SqlConstantExpression(e.value, LiteralType.number)
            : e;
    }

    // ---- self-contained subqueries: candidate as a whole, no recursion ---
    // (their inner columns belong to the subquery's own scope, not this one).

    override visitScalar(node: ScalarExpression): Expression {
        return this.add(node);
    }

    override visitExists(node: ExistsExpression): Expression {
        return this.add(node);
    }

    // A value-IN (`x IN (1,2,…)`) must translate its LHS — it may be a residual
    // date-part / method node the binder left for us. A subquery-IN keeps its select
    // opaque (its own scope), like the other subquery nodes.
    override visitIn(node: InExpression): Expression {
        if (node.select == null) {
            const expr = this.coerceDayOfWeek(this.visit(node.expression));
            return this.add(expr === node.expression ? node : InExpression.fromValues(expr, node.values!));
        }
        return this.add(node);
    }

    // ---- non-server nodes: never recursed, never nominated ---------------
    // A child projection has its own scope; parameters/properties/lambdas are
    // residual source nodes the reader handles, not server expressions.

    override visitProjection(node: ProjectionExpression): Expression {
        return node;
    }

    override visitParameter(node: ParameterExpression): Expression {
        return node;
    }

    // Date/time part access on a temporal column (`creationTime.year`, `.dayOfWeek`, …)
    // → DATEPART / EXTRACT. Signum handles date MemberExpressions in the nominator;
    // the binder leaves them as residual PropertyExpressions for us to lower. Any other
    // residual property (e.g. on a captured constant) passes through untranslated.
    override visitProperty(node: PropertyExpression): Expression {
        const obj = this.visit(node.object);
        if (obj.type instanceof TemporalType) {
            const translated = this.dateMemberPart(node.propertyName, obj);
            if (translated != null)
                return this.visit(translated);
            throw new Error(`The date member '${node.propertyName}' cannot be translated to SQL`);
        }
        return node;
    }

    // The datepart keyword per dialect for a JS date property (SQL Server name,
    // Postgres name). SQL Server: DATEPART(<kw>, x); Postgres: EXTRACT(<kw> from x).
    private static readonly dateParts: Record<string, readonly [string, string]> = {
        year: ["year", "year"],
        month: ["month", "month"],
        day: ["day", "day"],
        hour: ["hour", "hour"],
        minute: ["minute", "minute"],
        dayOfYear: ["dayofyear", "doy"],
        // dayOfWeek is handled specially (dayOfWeekIso) — it needs a DATEFIRST-independent
        // normalisation on SQL Server, not a plain DATEPART.
        // second / millisecond are handled specially too (subSecondPart) — PostgreSQL's EXTRACT is not
        // the integer component there.
        // Temporal.Duration component members are plural.
        hours: ["hour", "hour"],
        minutes: ["minute", "minute"],
    };

    private dateMemberPart(name: string, source: Expression): Expression | undefined {
        switch (name) {
            // `.date` truncates to the date (Signum's TrySqlDate); `.timeOfDay` keeps
            // only the time (TrySqlTime) — both a CAST in altea's modern dialects.
            case "date": return this.castTemporal("date", source, "date", "date");
            case "timeOfDay": return this.castTemporal("duration", source, "time", "time");
            // DateOnly.DayNumber: whole days since a fixed epoch.
            case "dayNumber":
                return this.isPostgres
                    ? new BinaryExpression("-", source, new SqlLiteralExpression("DATE '0001-01-01'"))
                    : this.sqlFunction(LiteralType.number, "DATEDIFF", new SqlLiteralExpression("day"), new SqlLiteralExpression("'0001-01-01'"), source);
            // dayOfWeek is Temporal-ISO (Mon=1..Sun=7); normalised per dialect (see below).
            case "dayOfWeek": return this.dayOfWeekIso(source);
            // The two sub-minute parts, singular (date/time) and plural (Duration component).
            case "second": case "seconds": return this.subSecondPart("second", source);
            case "millisecond": case "milliseconds": return this.subSecondPart("millisecond", source);
            // Duration.days — the WHOLE days of a duration, which is the floor of its total days and NOT
            // a DATEPART (`DATEPART(day, <time>)` is refused by SQL Server outright). Signum's
            // TimeSpan.Days takes the same floor over the same difference.
            case "days": {
                const totalDays = this.translateDurationMethod("total", source, [new ConstantExpression("days")])!;
                return this.sqlFunction(LiteralType.number, this.isPostgres ? "floor" : "FLOOR", totalDays);
            }
        }
        const parts = DbExpressionNominator.dateParts[name];
        return parts == null ? undefined : this.datePartFn(parts[0], parts[1], source);
    }

    // The `second` / `millisecond` COMPONENT, which is what `Temporal`'s member of that name answers and
    // what SQL Server's DATEPART answers — but NOT what PostgreSQL's EXTRACT does. There `second` carries
    // the fraction (12.789 for …:12.789) and `milliseconds` is the whole sub-minute expressed in
    // milliseconds (12789), so a bare EXTRACT made the two providers disagree on the same token.
    private subSecondPart(part: "second" | "millisecond", source: Expression): Expression {
        const raw = this.datePartFn(part, part === "second" ? "second" : "milliseconds", source);
        if (!this.isPostgres)
            return raw;
        const whole = this.sqlFunction(LiteralType.number, "FLOOR", raw);
        return part === "second" ? whole : new BinaryExpression("%", whole, new SqlConstantExpression(1000, LiteralType.number));
    }

    // The ISO day-of-week (Mon=1..Sun=7), matching the in-memory `Temporal.dayOfWeek`.
    // Postgres `EXTRACT(isodow …)` yields it directly. SQL Server `DATEPART(weekday …)`
    // depends on the session's `SET DATEFIRST`, so normalise it to ISO independently of
    // that setting: ((DATEPART(weekday, x) + @@DATEFIRST + 5) % 7) + 1. (Signum instead
    // reads the raw weekday and converts in the projector via @@DATEFIRST; altea folds the
    // conversion into SQL so the DB value already equals the Temporal one.)
    private dayOfWeekIso(source: Expression): Expression {
        if (this.isPostgres)
            // `isodow` is already ISO (Mon=1..Sun=7) — a single clean expression, no
            // conversion to delay.
            return this.sqlFunction(LiteralType.number, "EXTRACT", new SqlLiteralExpression("isodow"), source);
        // SQL Server: DATEPART(weekday) is DATEFIRST-dependent. Wrap the RAW weekday in a
        // ToDayOfWeek marker so the ISO conversion is delayed to the projector (Signum's
        // ToDayOfWeekExpression) and doesn't contaminate the SELECT/GROUP BY. In a WHERE the
        // marker is folded to server SQL instead (visitToDayOfWeek / fullTranslate).
        return new ToDayOfWeekExpression(this.sqlFunction(LiteralType.number, "DATEPART", new SqlLiteralExpression("weekday"), source));
    }

    // The server-side ISO normalisation of a raw SQL Server weekday, used only where the
    // value must live in SQL (a WHERE/predicate): ((weekday + @@DATEFIRST + 5) % 7) + 1.
    private ssWeekdayToIsoSql(weekday: Expression): Expression {
        const shifted = new BinaryExpression("+",
            new BinaryExpression("+", weekday, new SqlLiteralExpression("@@DATEFIRST", LiteralType.number)),
            new SqlConstantExpression(5, LiteralType.number));
        const mod = new BinaryExpression("%", shifted, new SqlConstantExpression(7, LiteralType.number));
        return new BinaryExpression("+", mod, new SqlConstantExpression(1, LiteralType.number));
    }

    // A raw weekday wrapped for delayed ISO conversion. Always left in place, nominating only
    // the raw inner: a projector compiles the ISO conversion (TranslatorBuilder), a comparison
    // folds it into server SQL (coerceDayOfWeek, below), and a bare ORDER BY key renders as
    // the raw inner (the formatter) — ordering by the raw weekday, exactly like Signum.
    override visitToDayOfWeek(node: ToDayOfWeekExpression): Expression {
        const inner = this.visit(node.expression);
        return inner === node.expression ? node : new ToDayOfWeekExpression(inner);
    }

    // Under IsFullNominateOrAggresive (a predicate / order-by / group key) a day-of-week VALUE
    // compared in SQL must have its ISO conversion evaluated server-side (Signum's
    // ExtractDayOfWeek). In a plain projector the comparison is left client-side (the projector
    // converts the raw column). A bare ToDayOfWeek key in ORDER BY is never a binary operand,
    // so it renders as the raw weekday.
    private coerceDayOfWeek(e: Expression): Expression {
        return this.isFullNominateOrAggresive && e instanceof ToDayOfWeekExpression
            ? this.visit(this.ssWeekdayToIsoSql(e.expression))
            : e;
    }

    override visitLambda(node: LambdaExpression): Expression {
        return node;
    }
}

export function nominate(expr: Expression, isPostgres: boolean, aggressive = false): { candidates: Set<Expression>; expression: Expression } {
    return DbExpressionNominator.nominate(expr, isPostgres, aggressive);
}

export function fullNominate(expr: Expression, isPostgres: boolean): Expression {
    return DbExpressionNominator.translate(expr, isPostgres);
}
