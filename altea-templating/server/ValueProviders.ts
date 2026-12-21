import { Entity, type BaseEntity } from "@altea/altea/data/entity";
import { Decimal, Temporal } from "@altea/altea/data/basics";
import { defaultFormat, tryGetTypeInfo, TypeReference, type FieldInfo, type TypeInfo } from "@altea/altea/data/reflection";
import { cleanTypeName, isModifiableType, resolveEnum, resolveType } from "@altea/altea/data/registration";
import { usingLegacyPropertyPaths } from "@altea/altea/data/propertyRoute";
import { CultureInfo } from "@altea/altea/data/utils/cultureInfo";
import { Clock } from "@altea/altea/data/utils/clock";
import { Enum } from "@altea/altea/data/enum";
import type { QueryName } from "@altea/altea/data/dynamicQuery/queryUtils";
import { getKey } from "@altea/altea/data/dynamicQuery/queryUtils";
import { SubTokensOptions, type QueryToken } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import { toArraySeparator } from "@altea/altea/data/dynamicQuery/tokens/collectionToArrayToken";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { FilterOperationKeys } from "@altea/altea/server/dynamicQuery/requests";
import type { ResultColumn, ResultRow, ResultTable } from "@altea/altea/server/dynamicQuery/resultTable";
import { parseFilterValue } from "@altea/altea-user-assets/data/FilterValueString";
import { TemplateTokenMessage } from "../data/Templating";
import { distinctSingle, groupByColumn, scapeColon, ScopedDictionary } from "./TemplateUtils";
// TYPE-only: TemplateSync imports this module, so a runtime import would close a cycle. The providers only
// ever name the context as a parameter type, so the `import type` is erased and nothing circles.
import type { TemplateSynchronizationContext } from "./TemplateSync";
import type { Type } from "@altea/altea/data/entity";

// Port of Signum.Templating's ValueProviders.cs — see port/Templating.md.
//
// Everything a `@[…]` bracket can name:
//
//   `@[Customer.Name]`   the QUERY (implicit)     → TokenValueProvider
//   `@[q:Customer.Name]` the QUERY (explicit)     → TokenValueProvider
//   `@[m:ShortAddress]`  the MODEL                → ModelValueProvider
//   `@[g:Now]`           a GLOBAL variable        → GlobalValueProvider
//   `@[n:Order.State]`   a NICE NAME              → NiceNameValueProvider
//   `@[d:…]`             a DATE expression        → DateValueProvider
//   `@[$line.Product]`   a $variable's member     → ContinueValueProvider
//   `@[42]` / `@["x"]`   a constant               → ConstantValueProvider
//
// A parser carries the QUERY NAME and `ParsedToken` resolves through `QueryLogic.getToken`. That
// resolution is CASE-SENSITIVE — it walks reflected member names — so a stored token must match exactly.
//
// A QueryContext is FLAT (one ResultTable, no sub-query map), so `@foreach` over an `…Element` token works
// but nested sub-queries are not expressible; and a `@foreach` groups by the token's own VALUE, so two
// collection rows carrying equal values are ONE group.
//
// `@[t:…]` (translate-instance) reports an error at PARSE time rather than silently falling back. Its
// recorded reason — "altea has no PropertyRouteTranslationLogic" — is out of date: that landed with
// @altea/altea-translations, so this is now a follow-up rather than a blocker. See
// port/Templating.md.

/**
 * The class a template's MODEL is — an `EmailModel<T>` / `OfficeModel<T>` / `SMSModel<T>` subclass; templating
 * itself only needs a class. A `@[m:…]` chain is read off the live instance; its steps are validated against
 * reflection only when the class has any. The name is what the model registries key on.
 */
export type ModelClass = abstract new (...args: never[]) => object;

/** The registry name of a model class: cleanTypeName reads only the class (its name and legacy declaration),
 *  so it answers for a plain model class exactly as for an entity. */
export function modelClassName(modelType: ModelClass): string {
    return cleanTypeName(modelType as Type<BaseEntity>);
}

/** The class name in a LEGACY full .NET name of a model — `Ns.Sub.Model`, or `Ns.Outer+Model` for a nested class —
 *  which Signum still accepts on import (EmailModelLogic / WordModelLogic `GetXModelEntity`). */
export function legacyClassName(fullName: string): string {
    return fullName.split(/[.+]/).pop()!;
}

/** What a value provider needs from the parse in progress. */
export interface ITemplateParser {
    /** The MODEL type (a reflected entity/model ctor) this template is written against, if any. */
    readonly modelType: ModelClass | undefined;
    /** The QUERY this template is written against, if any. */
    readonly queryName: QueryName | undefined;
    assertQueryName(action: string): QueryName;
    readonly variables: ScopedDictionary<ValueProviderBase>;
    /** A quantifier declares its lambda parameter for the length of its body only. */
    newVariableScope(): Disposable;
    addError(fatal: boolean, error: string): void;
}

/** The RUNTIME side: the entity / culture / query rows a print runs over. */
export abstract class TemplateParameters {
    constructor(
        public readonly entity: Entity | null,
        public readonly culture: string,
        public readonly queryContext: QueryContext | undefined,
    ) { }

    runtimeVariables: ScopedDictionary<unknown> = new ScopedDictionary<unknown>(undefined);

    abstract getModel(): object;

    /** A nested runtime-variable scope for one @foreach iteration. */
    scope(): Disposable {
        const old = this.runtimeVariables;
        this.runtimeVariables = new ScopedDictionary<unknown>(old);
        return { [Symbol.dispose]: () => { this.runtimeVariables = old; } };
    }
}

/** The executed query's rows, plus the "which rows am I looking at right now" window that @foreach narrows. */
export class QueryContext {
    readonly resultColumns = new Map<string, ResultColumn>();
    /** The nested table a `@foreach` over a Nested token is iterating, keyed by that token. */
    readonly subQueryContext = new Map<string, QueryContext>();
    private rows: readonly ResultRow[];

    constructor(public readonly queryName: QueryName, public readonly resultTable: ResultTable) {
        for (const c of resultTable.columns)
            this.resultColumns.set(c.token.fullKey(), c);
        if (resultTable.entityColumn != undefined)
            this.resultColumns.set(resultTable.entityColumn.token.fullKey(), resultTable.entityColumn);

        this.rows = resultTable.rows;
    }

    get currentRows(): readonly ResultRow[] { return this.rows; }

    column(token: QueryToken): ResultColumn {
        const c = this.resultColumns.get(token.fullKey());
        if (c == undefined)
            throw new Error(`No column for token '${token.fullKey()}' in the executed query — the template's tokens and the query's columns disagree`);
        return c;
    }

    getMainOrSubQueryContext(queryToken: QueryToken): QueryContext {
        const nested = queryToken.hasNested();
        if (nested == undefined)
            return this;

        const sub = this.getMainOrSubQueryContext(nested.parent!).subQueryContext.get(nested.fullKey());
        if (sub == undefined)
            throw new Error(`No SubQueryContext for ${nested.fullKey()} found. Missing @foreach?`);
        return sub;
    }

    /** Narrow to one @foreach group for the block's body. */
    overrideRows(rows: readonly ResultRow[]): Disposable {
        const old = this.rows;
        this.rows = rows;
        return { [Symbol.dispose]: () => { this.rows = old; } };
    }
}

// ---- ValueProviderBase ------------------------------------------------------------------------------------

export abstract class ValueProviderBase {
    /** The `$name` this provider was declared as (`@[X] as $x`), if any. */
    variable: string | undefined;

    /** True when the provider is the subject of a @foreach (so `$var` yields an ELEMENT, not the collection). */
    isForeach: boolean = false;

    abstract getValue(p: TemplateParameters): unknown;

    abstract get format(): string | undefined;

    /** The static type this provider yields, when it is known (used to parse a comparison's constant). */
    abstract get type(): TypeReference | undefined;

    abstract equalsProvider(other: ValueProviderBase): boolean;

    /** Every query token this provider needs in the executed query. */
    abstract fillQueryTokens(list: QueryToken[], forForeach: boolean): void;

    /**
     * Repair whatever this provider NAMES, against the recorded renames — Signum's `Synchronize`.
     *
     * `remainingText` is what the console prints after the token, so whoever answers the prompt can see
     * which construct it came from (`@declare`, `@[]`, `@foreach[]`). Driven by the NODE walk — see
     * `TemplateSynchronizationContext` for the whole pass.
     */
    abstract synchronize(sc: TemplateSynchronizationContext, remainingText: string): Promise<void>;

    /** The bracket BODY, as it should be written back out. */
    abstract toStringInternal(sb: string[], variables: ScopedDictionary<ValueProviderBase>): void;

    toStringWithoutBrackets(variables: ScopedDictionary<ValueProviderBase>): string {
        const sb: string[] = [];
        this.toStringInternal(sb, variables);
        return sb.join("");
    }

    toStringBrackets(sb: string[], variables: ScopedDictionary<ValueProviderBase>, format: string | undefined): void {
        sb.push("[");
        this.toStringInternal(sb, variables);
        if (format != undefined && format !== "")
            sb.push(format);
        sb.push("]");
        if (this.variable != undefined && this.variable !== "")
            sb.push(" as " + this.variable);
    }

    toString(): string {
        const sb: string[] = [];
        this.toStringBrackets(sb, new ScopedDictionary<ValueProviderBase>(undefined), undefined);
        return sb.join("");
    }

    /** Publish this provider's `$name` into the scope. */
    declare(variables: ScopedDictionary<ValueProviderBase>): void {
        if (this.variable == undefined || this.variable === "")
            return;

        const already = variables.tryGet(this.variable);
        if (already != undefined) {
            if (already.equalsProvider(this))
                return;
            throw new Error("Redeclaring variable " + this.variable + " with another value");
        }

        variables.add(this.variable, this);
    }

    /** Iterate this provider's collection, running `forEachElement` per item. */
    foreach(p: TemplateParameters, forEachElement: () => void): void {
        const collection = this.getValue(p) as Iterable<unknown> | null | undefined;
        if (collection == null)
            return;

        for (const item of collection) {
            using _ = p.scope();
            if (this.variable != undefined)
                p.runtimeVariables.add(this.variable, item);
            forEachElement();
        }
    }

    // The optional one-letter provider prefix.
    private static readonly typeTokenRegex = /^(?:(?<type>[\w]):)?(?<token>[\s\S]*)$/;

    /** The bracket body → a provider. */
    static tryParse(typeToken: string, variable: string | undefined, tp: ITemplateParser): ValueProviderBase | undefined {
        const match = ValueProviderBase.typeTokenRegex.exec(typeToken)!;
        const type = match.groups!["type"] ?? "";
        const token = match.groups!["token"];

        const assertNoCollectionToken = (pt: ParsedToken): void => {
            // Does this token's VALUE hold many rows?
            // NOT `isCollectionToken()`, which asks the opposite-ish question ("is this a collection
            // BOUNDARY token", i.e. Element / AnyAll / Nested). Using that inverted the rule: it accepted
            // `@[details]` (a raw collection, unprintable) and rejected `@[details.Element]` (the correct
            // form). Found by rendering a real `@foreach[details.Element]` template end to end.
            if (pt.queryToken != undefined && pt.queryToken.type?.array === true)
                tp.addError(false, `@[${typeToken}] is a collection, missing 'Element' token at the end`);
        };

        switch (type) {
            case "": {
                if (token.startsWith("$")) {
                    const v = beforeDot(token) ?? token;
                    const vp = tp.variables.tryGet(v);
                    if (vp == undefined) {
                        tp.addError(false, `Variable '${v}' is not defined at this scope`);
                        return undefined;
                    }
                    if (!(vp instanceof TokenValueProvider))
                        return assign(new ContinueValueProvider(afterDot(token), vp, tp), variable);
                }

                const constant = ConstantValueProvider.tryParseConstantValue(token);
                if (constant !== notAConstant)
                    return assign(new ConstantValueProvider(constant), variable);

                const result = ParsedToken.tryParseToken(token,
                    SubTokensOptions.CanElement | SubTokensOptions.CanToArray | SubTokensOptions.CanNested,
                    tp.assertQueryName("parse " + token), tp.variables, (f, e) => tp.addError(f, e));
                assertNoCollectionToken(result);
                return assign(new TokenValueProvider(result, false), variable);
            }
            case "q": {
                const result = ParsedToken.tryParseToken(token,
                    SubTokensOptions.CanElement | SubTokensOptions.CanToArray | SubTokensOptions.CanNested,
                    tp.assertQueryName("parse " + token), tp.variables, (f, e) => tp.addError(f, e));
                assertNoCollectionToken(result);
                return assign(new TokenValueProvider(result, true), variable);
            }
            case "t":
                // See the header: no PropertyRouteTranslationLogic in altea.
                tp.addError(false, "The 't:' (translate instance) value provider is not supported in altea");
                return undefined;
            case "m":
                return assign(new ModelValueProvider(token, tp.modelType, tp), variable);
            case "g":
                return assign(new GlobalValueProvider(token, tp), variable);
            case "d":
                return assign(new DateValueProvider(token, tp), variable);
            case "n":
                return assign(new NiceNameValueProvider(token, tp.modelType, tp), variable);
            default:
                tp.addError(false, `${type} is not a recognized value provider (q:Query, m:Model, g:Global, n:NiceName, d:Date or just blank)`);
                return undefined;
        }
    }

    /** Can this comparison's right-hand text be read as my type? */
    validateConditionValue(valueString: string, operation: FilterOperationKeys | undefined, addError: (fatal: boolean, error: string) => void): void {
        // A condition over an in-memory collection compares each element, so the value is of the element type.
        const type = this.type?.elementType ?? this.type;
        if (type == undefined)
            return;

        try {
            parseConstant(valueString, type, operation === FilterOperationKeys.IsIn || operation === FilterOperationKeys.IsNotIn);
        } catch (e) {
            addError(false, `Impossible to convert '${valueString}' to ${type.getTypeName()}: ${(e as Error).message}`);
        }
    }
}

function assign<T extends ValueProviderBase>(vp: T, variable: string | undefined): T {
    vp.variable = variable === "" ? undefined : variable;
    return vp;
}

// ---- ParsedToken ----------------------------------------------------------------------------------------

/** The token STRING plus (once it resolves) the QueryToken behind it. */
export class ParsedToken {
    queryToken: QueryToken | undefined;
    /** What `tokenString` resolved to when parsed: while `queryToken` is still that, the text is written
     *  back as it was typed (`Entity.Name` stays `Entity.Name`, not the rootless `Name`). */
    private parsedQueryToken: QueryToken | undefined;

    constructor(public tokenString: string, public readonly queryName: QueryName) { }

    static tryParseToken(
        tokenString: string,
        options: SubTokensOptions,
        queryName: QueryName,
        variables: ScopedDictionary<ValueProviderBase>,
        addError: (fatal: boolean, error: string) => void,
    ): ParsedToken {
        const result = new ParsedToken(tokenString, queryName);
        const errorCtx = `Parsing '${tokenString}': `;

        if (tokenString.startsWith("$")) {
            const v = beforeDot(tokenString) ?? tokenString;
            const vp = variables.tryGet(v);
            if (vp == undefined) {
                addError(false, errorCtx + `Variable '${v}' is not defined at this scope`);
                return result;
            }
            if (!(vp instanceof TokenValueProvider)) {
                addError(false, errorCtx + `Variable '${v}' is not a token`);
                return result;
            }
            if (vp.parsedToken.queryToken == undefined) {
                addError(false, errorCtx + `Variable '${v}' is not correctly parsed`);
                return result;
            }

            const after = afterDot(tokenString);
            tokenString = vp.parsedToken.queryToken.fullKey() + (after == undefined ? "" : "." + after);
        }

        try {
            result.queryToken = result.parsedQueryToken = QueryLogic.getToken(queryName, tokenString, options);
        } catch (e) {
            addError(false, errorCtx + (e as Error).message);
        }
        return result;
    }

    /** Write a token back using the SHORTEST `$var` prefix that covers it. */
    simplifyToken(variables: ScopedDictionary<ValueProviderBase>, token: string): string {
        let best: { key: string; fullKey: string } | undefined;

        for (const [key, value] of variables.entries()) {
            if (!(value instanceof TokenValueProvider) || value.parsedToken.queryToken == undefined)
                continue;
            const fullKey = value.parsedToken.queryToken.fullKey();
            if (token !== fullKey && !token.startsWith(fullKey + "."))
                continue;
            if (best == undefined || fullKey.length > best.fullKey.length)
                best = { key, fullKey };
        }

        return best == undefined ? token : best.key + token.slice(best.fullKey.length);
    }

    stringify(variables: ScopedDictionary<ValueProviderBase>): string {
        return this.queryToken == undefined || this.queryToken === this.parsedQueryToken ? this.tokenString
            : this.simplifyToken(variables, this.queryToken.fullKey());
    }

    equalsToken(other: ParsedToken): boolean {
        return other.tokenString === this.tokenString
            && (other.queryToken?.fullKey() ?? null) === (this.queryToken?.fullKey() ?? null);
    }
}

// ---- TokenValueProvider (`@[Entity.UserName]` / `@[q:Entity.UserName]`) ---------------------------------

export class TokenValueProvider extends ValueProviderBase {
    constructor(public readonly parsedToken: ParsedToken, public readonly isExplicit: boolean) { super(); }

    // `canAny: false` — a bare `@[Token]` is a VALUE, and Any/All are conditions. `@any[…]` is where they
    // belong, and ConditionCompare asks for them there.
    override async synchronize(sc: TemplateSynchronizationContext, remainingText: string): Promise<void> {
        await sc.synchronizeToken(this.parsedToken, remainingText, false);
    }

    override getValue(p: TemplateParameters): unknown {
        const qc = p.queryContext!.getMainOrSubQueryContext(this.parsedToken.queryToken!);
        if (qc.currentRows.length === 0)
            return null;

        const value = distinctSingle(qc.currentRows, qc.column(this.parsedToken.queryToken!));

        const cta = this.parsedToken.queryToken!.hasToArray();
        if (cta != undefined) {
            const array = Array.isArray(value) ? value : value == null ? [] : [value];
            return array.join(toArraySeparator(cta.toArrayType));
        }

        return value;
    }

    /** The context whose rows this token reads: the main one, or the nested table of the current row,
     *  opened here when no enclosing @foreach has opened it yet. */
    getOrCreateQueryContext(p: TemplateParameters): { qc: QueryContext, [Symbol.dispose]: () => void } {
        const token = this.parsedToken.queryToken!;
        const cnt = token.hasNested();
        if (cnt == undefined)
            return { qc: p.queryContext!.getMainOrSubQueryContext(token), [Symbol.dispose]: () => { } };

        const pc = p.queryContext!.getMainOrSubQueryContext(cnt.parent!);
        const already = pc.subQueryContext.get(cnt.fullKey());
        if (already != undefined)
            return { qc: already, [Symbol.dispose]: () => { } };

        if (pc.currentRows.length === 0)
            throw new Error("No Current Rows");
        if (pc.currentRows.length > 1)
            throw new Error(`More than one Row when accesing nested query ${cnt.fullKey()},\nmaybe mixing 'Nested' and 'Element' at the same level?`);

        const table = pc.column(cnt).values[pc.currentRows[0].index] as ResultTable;
        const qc = new QueryContext(pc.queryName, table);
        pc.subQueryContext.set(cnt.fullKey(), qc);

        return { qc, [Symbol.dispose]: () => { pc.subQueryContext.delete(cnt.fullKey()); } };
    }

    override foreach(p: TemplateParameters, forEachElement: () => void): void {
        using context = this.getOrCreateQueryContext(p);
        const qc = context.qc;
        const col = qc.column(this.parsedToken.queryToken!);

        for (const group of groupByColumn(qc.currentRows, col)) {
            using _1 = p.scope();
            using _2 = qc.overrideRows(group);
            forEachElement();
        }
    }

    override get format(): string | undefined { return this.parsedToken.queryToken?.format; }

    override get type(): TypeReference | undefined { return this.parsedToken.queryToken?.type; }

    override fillQueryTokens(list: QueryToken[], _forForeach: boolean): void {
        list.push(this.parsedToken.queryToken!);
    }

    override toStringInternal(sb: string[], variables: ScopedDictionary<ValueProviderBase>): void {
        if (this.isExplicit)
            sb.push("q:");
        sb.push(this.parsedToken.stringify(variables));
    }

    override equalsProvider(other: ValueProviderBase): boolean {
        return other instanceof TokenValueProvider && other.parsedToken.equalsToken(this.parsedToken);
    }
}

// ---- Member chains (`@[m:A.B(C)]`, `@[g:Now.Year]`, `@[$line.Product]`) ----------------------------------

/** One step of a member chain: a property/field/method NAME, with the
 *  argument providers when it is a method call. */
export class MemberWithArguments {
    constructor(public readonly member: string, public readonly args: ValueProviderBase[] | undefined) { }

    stringify(variables: ScopedDictionary<ValueProviderBase>): string {
        return this.member + (this.args == undefined ? ""
            : "(" + this.args.map(a => a.toStringWithoutBrackets(variables)).join(", ") + ")");
    }
}

const parenthesisRegex = /\([^)]*\)/g;

/** Split `A.B(x, y).C` into member steps, validating each against the
 *  reflected type when one is known.
 *
 *  There is no runtime member table for a plain class, so validation uses the reflected FieldInfos when
 *  the step's owner is a reflected entity and otherwise accepts the name. A method is called with its
 *  arguments followed by the TemplateParameters. */
export function getMembers(fieldOrPropertyChain: string | undefined, tp: ITemplateParser): MemberWithArguments[] | undefined {
    const members: MemberWithArguments[] = [];
    const parens: string[] = [];
    const replaced = (fieldOrPropertyChain ?? "").trim().replace(parenthesisRegex, a => {
        parens.push(a);
        return `($$${parens.length - 1}$$)`;
    });

    for (const part of replaced.split(".").filter(p => p.length > 0)) {
        if (part.endsWith("$$)")) {
            const index = Number(part.slice(part.indexOf("($$") + 3, part.lastIndexOf("$$)")));
            const parameterString = parens[index];
            const argStrings = parameterString.slice(1, -1).split(",").map(a => a.trim()).filter(a => a.length > 0);
            const args = argStrings.map(a => ValueProviderBase.tryParse(a, undefined, tp));
            if (args.some(a => a == undefined))
                return undefined;

            members.push(new MemberWithArguments(part.slice(0, part.indexOf("($$")).trim(), args as ValueProviderBase[]));
        } else {
            members.push(new MemberWithArguments(part, undefined));
        }
    }

    return members;
}

/** Read one member step off a value. A method step receives its
 *  arguments plus the TemplateParameters, so a model can format with the culture. */
export function getter(mwa: MemberWithArguments, target: object, p: TemplateParameters): unknown {
    let owner = target;
    let name = legacyMemberName(owner, mwa.member);

    // LEGACY MODE: Signum's MList<T> yields the element, so a step missing on a collection row is the
    // row's `@valueField` — the rule `legacySubToken` applies to query tokens.
    if (usingLegacyPropertyPaths() && !hasMember(owner, name)) {
        const element = valueFieldElement(owner);
        if (element != undefined) {
            owner = element;
            name = legacyMemberName(owner, mwa.member);
        }
    }

    const value = (owner as Record<string, unknown>)[name];

    if (typeof value === "function") {
        const args = (mwa.args ?? []).map(a => a.getValue(p));
        return (value as (...a: unknown[]) => unknown).apply(owner, [...args, p]);
    }

    if (mwa.args != undefined)
        throw new Error(`'${mwa.member}' is not a method on ${owner.constructor.name}`);

    return value;
}

/** LEGACY MODE: a Signum template spells fields PascalCase; the name as written still wins. */
function legacyMemberName(target: object, member: string): string {
    if (!usingLegacyPropertyPaths() || hasMember(target, member))
        return member;

    const lower = member.firstLower();
    return lower !== member && hasMember(target, lower) ? lower : member;
}

// `in` alone misses a reflected field an instance never assigned.
function hasMember(target: object, name: string): boolean {
    return name in target || tryGetTypeInfo(target.constructor)?.fields[name] != undefined;
}

function valueFieldElement(row: object): object | undefined {
    const vf = tryGetTypeInfo(row.constructor)?.valueField;
    const value = vf == undefined ? undefined : (row as Record<string, unknown>)[vf.name];
    return value != null && typeof value === "object" ? value : undefined;
}

/** A reflected field by name; in legacy mode also its firstLower form, as `PropertyRoute.add` reads it. */
function reflectedField(ti: TypeInfo | undefined, member: string): FieldInfo | undefined {
    return ti?.members?.[member]
        ?? (usingLegacyPropertyPaths() ? ti?.members?.[member.firstLower()] : undefined);
}

/** Walk a member chain over a starting value, stopping at the first null. A chain that never RESOLVED —
 *  the parse reported an error for it — is not walkable: SAY SO, rather than failing deep inside the
 *  loop. */
function walk(members: readonly MemberWithArguments[] | undefined, start: unknown, p: TemplateParameters, what?: string): unknown {
    if (members == undefined)
        throw new Error(`Cannot read '${what ?? "the member chain"}': it did not resolve when the template was parsed`);

    let value = start;
    for (const m of members) {
        if (value == null)
            return null;
        value = getter(m, value as object, p);
    }
    return value;
}

/** The declared TypeReference of the LAST step of a member chain, when the chain starts at a reflected
 *  type and every step is a reflected FIELD. Otherwise undefined — a template can still print it, it just
 *  cannot type-check a comparison's constant against it. */
function chainType(startType: ModelClass | undefined, members: readonly MemberWithArguments[]): TypeReference | undefined {
    let current = startType;
    let result: TypeReference | undefined;

    for (const m of members) {
        if (current == undefined || m.args != undefined)
            return undefined;
        let ti = tryGetTypeInfo(current);
        let fi = reflectedField(ti, m.member);
        const elementType = usingLegacyPropertyPaths() ? ti?.valueField?.getFunction() : undefined;
        if (fi == undefined && elementType != undefined) {
            ti = tryGetTypeInfo(elementType);
            fi = reflectedField(ti, m.member);
        }
        if (fi == undefined)
            return undefined;
        result = fi;
        current = fi.getFunction();
    }

    return result;
}

// ---- ModelValueProvider (`@[m:CurrentCode]`) ------------------------------------------------------------

export class ModelValueProvider extends ValueProviderBase {
    private members: MemberWithArguments[] | undefined;

    constructor(private fieldOrPropertyChain: string, private readonly modelType: ModelClass | undefined, tp: ITemplateParser) {
        super();
        if (modelType == undefined) {
            tp.addError(false, TemplateTokenMessage.ImpossibleToAccess0BecauseTheTemplateHAsNo1.niceToString(fieldOrPropertyChain, "Model"));
            return;
        }
        this.members = getMembers(fieldOrPropertyChain, tp);
    }

    // A model member chain: fixed against the MEMBER bucket, then written back in its new spelling, so the
    // template's own text carries the rename.
    override async synchronize(sc: TemplateSynchronizationContext, _remainingText: string): Promise<void> {
        if (this.members == undefined) {
            this.members = await sc.getMembers(this.fieldOrPropertyChain, sc.modelType);

            if (this.members != undefined)
                this.fieldOrPropertyChain = this.members.map(m => m.stringify(sc.variables)).join(".");
        }

        this.declare(sc.variables);
    }

    override getValue(p: TemplateParameters): unknown {
        return walk(this.members, p.getModel(), p, "m:" + this.fieldOrPropertyChain);
    }

    override get format(): string | undefined { return formatOf(this.type); }

    override get type(): TypeReference | undefined {
        return this.members == undefined ? undefined : chainType(this.modelType, this.members);
    }

    override fillQueryTokens(list: QueryToken[], _forForeach: boolean): void {
        for (const m of this.members ?? [])
            for (const a of m.args ?? [])
                a.fillQueryTokens(list, false);
    }

    override toStringInternal(sb: string[], variables: ScopedDictionary<ValueProviderBase>): void {
        sb.push("m:");
        sb.push(this.members == undefined ? this.fieldOrPropertyChain : this.members.map(a => a.stringify(variables)).join("."));
    }

    override equalsProvider(other: ValueProviderBase): boolean {
        return other instanceof ModelValueProvider && other.fieldOrPropertyChain === this.fieldOrPropertyChain;
    }
}

// ---- NiceNameValueProvider (`@[n:Order.State]`) ---------------------------------------------------------

// Signum's `[ExportNiceNames(typeof(X), "Alias")]` on a model: `@[n:Alias.Member]` prints the nice name of a
// member of X, an enum or a message container. Inherited by subclasses of the model.
const exportedNiceNames = new Map<Function, Map<string, object>>();

export function exportNiceNames(modelType: Function, alias: string, container: object): void {
    let aliases = exportedNiceNames.get(modelType);
    if (aliases == undefined)
        exportedNiceNames.set(modelType, aliases = new Map());
    aliases.set(alias, container);
}

function exportedNiceName(modelType: ModelClass | undefined, alias: string, member: string): (() => string) | undefined {
    for (let t: Function | null = modelType ?? null; t != null && t !== Function.prototype; t = Object.getPrototypeOf(t) as Function | null) {
        const container = exportedNiceNames.get(t)?.get(alias) as Record<string, unknown> | undefined;
        if (container == undefined || !(member in container))
            continue;

        const value = container[member];
        if (value != null && typeof (value as { niceToString?: unknown }).niceToString === "function")
            return () => (value as { niceToString(): string }).niceToString();

        return () => Enum.niceName(container as never, value as never);
    }
    return undefined;
}

/** Print a TRANSLATED name rather than a value: a type's nice name, a
 *  property's nice name, or an enum member's nice name.
 *
 *  The chain resolves against the TypeInfo / FieldInfo registry and accepts a leading TYPE NAME as well
 *  as a model member, so `@[n:OrderEntity.State]` works with no alias declaration. */
export class NiceNameValueProvider extends ValueProviderBase {
    private resolved: (() => string) | undefined;

    constructor(private readonly fieldOrMessageChain: string, modelType: ModelClass | undefined, tp: ITemplateParser) {
        super();
        const parts = fieldOrMessageChain.split(".");

        const exported = parts.length === 2 ? exportedNiceName(modelType, parts[0], parts[1]) : undefined;
        if (exported != undefined) {
            this.resolved = exported;
            return;
        }

        // The chain's ROOT: a member of the model, or a registered type name.
        let currentType: Type<BaseEntity> | undefined;
        if (modelType != undefined) {
            const fi = reflectedField(tryGetTypeInfo(modelType), parts[0]);
            currentType = fi?.getFunction();
        }
        currentType ??= tryResolveTypeByName(parts[0]);

        if (currentType == undefined) {
            tp.addError(false, `Type '${modelType?.name ?? "?"}' does not have a property or field with name '${parts[0]}', and '${parts[0]}' is not a registered type name`);
            return;
        }

        if (parts.length === 1) {
            const ctor = currentType;
            this.resolved = () => ctor.niceName();
            return;
        }

        let ctor: Type<BaseEntity> | undefined = currentType;
        for (let i = 1; i < parts.length; i++) {
            const ti: TypeInfo | undefined = ctor == undefined ? undefined : tryGetTypeInfo(ctor);
            const fi: FieldInfo | undefined = reflectedField(ti, parts[i]);
            const enumObj = ctor == undefined ? undefined : (ctor as object);

            if (fi != undefined) {
                if (i === parts.length - 1) {
                    const owner = ctor!;
                    const name = fi.name;
                    this.resolved = () => (owner as typeof Entity).nicePropertyName(name);
                    return;
                }
                ctor = fi.getFunction();
                continue;
            }

            // An enum MEMBER (`@[n:OrderState.Shipped]`) — the last step off an enum object.
            if (i === parts.length - 1 && enumObj != undefined && parts[i] in enumObj) {
                const e = enumObj as Record<string, unknown>;
                const member = parts[i];
                this.resolved = () => Enum.niceName(e as never, e[member] as never);
                return;
            }

            tp.addError(false, `'${parts.slice(0, i).join(".")}' does not have a property/field with name '${parts[i]}'`);
            return;
        }
    }

    override getValue(_p: TemplateParameters): unknown {
        if (this.resolved == undefined)
            return `Error getting ${this.fieldOrMessageChain}`;
        try {
            return this.resolved();
        } catch (e) {
            return `Error getting ${this.fieldOrMessageChain}: ${(e as Error).message}`;
        }
    }

    override get type(): TypeReference | undefined { return new TypeReference({ typeName: "String" }); }
    override get format(): string | undefined { return undefined; }

    override fillQueryTokens(_list: QueryToken[], _forForeach: boolean): void { }

    override toStringInternal(sb: string[], _variables: ScopedDictionary<ValueProviderBase>): void {
        sb.push("n:");
        sb.push(this.fieldOrMessageChain);
    }

    override equalsProvider(other: ValueProviderBase): boolean {
        return other instanceof NiceNameValueProvider && other.fieldOrMessageChain === this.fieldOrMessageChain;
    }

    // A NICE NAME chain (`@[n:Order.ShipDate]`) names a member for its LABEL, not for its value, and it is
    // resolved at parse time into a `() => string`. A rename would have to be replayed through the same
    // root-then-members walk the constructor does, and this provider keeps no member list to rewrite —
    // so it is left alone, and a renamed member surfaces as the parse error it already does.
    // Signum's own is likewise a no-op here.
    override async synchronize(_sc: TemplateSynchronizationContext, _remainingText: string): Promise<void> { }
}

// ---- GlobalValueProvider (`@[g:Now]`) -------------------------------------------------------------------

/** One `@[g:Key]` variable: how to read it, what it yields, how to format it. */
export interface GlobalVariable {
    getValue: (p: TemplateParameters) => unknown;
    type: TypeReference;
    format?: string;
}

export class GlobalValueProvider extends ValueProviderBase {
    /** The process-wide registry. */
    static readonly globalVariables = new Map<string, GlobalVariable>();

    static registerGlobalVariable(key: string, getValue: (p: TemplateParameters) => unknown, type: TypeReference, format?: string): void {
        GlobalValueProvider.globalVariables.set(key, { getValue, type, format });
    }

    private globalKey: string;
    private remainingFieldsOrProperties: string | undefined;
    private members: MemberWithArguments[] | undefined;

    constructor(fieldOrPropertyChain: string, tp: ITemplateParser) {
        super();
        this.globalKey = beforeDot(fieldOrPropertyChain) ?? fieldOrPropertyChain;
        this.remainingFieldsOrProperties = afterDot(fieldOrPropertyChain);

        const gv = GlobalValueProvider.globalVariables.get(this.globalKey);
        if (gv == undefined)
            tp.addError(false, `The global key ${this.globalKey} was not found`);

        if (this.remainingFieldsOrProperties != undefined && gv != undefined)
            this.members = getMembers(this.remainingFieldsOrProperties, tp);
    }

    override getValue(p: TemplateParameters): unknown {
        const gv = GlobalValueProvider.globalVariables.get(this.globalKey);
        if (gv == undefined)
            return null;

        const value = gv.getValue(p);
        return this.members == undefined ? value : walk(this.members, value, p, "g:" + this.globalKey);
    }

    override get format(): string | undefined {
        const gv = GlobalValueProvider.globalVariables.get(this.globalKey);
        return this.members == undefined ? gv?.format ?? formatOf(this.type) : formatOf(this.type);
    }

    override get type(): TypeReference | undefined {
        const gv = GlobalValueProvider.globalVariables.get(this.globalKey);
        if (this.remainingFieldsOrProperties == undefined || this.remainingFieldsOrProperties === "")
            return gv?.type;
        return this.members == undefined ? undefined : chainType(gv?.type.getFunction(), this.members);
    }

    override fillQueryTokens(list: QueryToken[], _forForeach: boolean): void {
        for (const m of this.members ?? [])
            for (const a of m.args ?? [])
                a.fillQueryTokens(list, false);
    }

    override toStringInternal(sb: string[], variables: ScopedDictionary<ValueProviderBase>): void {
        sb.push("g:");
        sb.push(this.globalKey);
        if (this.remainingFieldsOrProperties != undefined && this.remainingFieldsOrProperties !== "") {
            sb.push(".");
            sb.push(this.members == undefined ? this.remainingFieldsOrProperties : this.members.map(a => a.stringify(variables)).join("."));
        }
    }

    override equalsProvider(other: ValueProviderBase): boolean {
        return other instanceof GlobalValueProvider
            && other.globalKey === this.globalKey
            && other.remainingFieldsOrProperties === this.remainingFieldsOrProperties;
    }

    // TWO renames, in the two buckets that exist for exactly this: the GLOBAL key itself (an app renamed a
    // registered `@[g:…]` variable), and then any member chain read off it.
    override async synchronize(sc: TemplateSynchronizationContext, _remainingText: string): Promise<void> {
        this.globalKey = await sc.tokenSync.askRename("Global", null, this.globalKey,
            [...GlobalValueProvider.globalVariables.keys()], sc.stringDistance) ?? this.globalKey;

        if (this.remainingFieldsOrProperties != undefined && this.remainingFieldsOrProperties !== ""
            && this.members == undefined) {

            const gv = GlobalValueProvider.globalVariables.get(this.globalKey);
            this.members = await sc.getMembers(this.remainingFieldsOrProperties, gv?.type.getFunction());

            if (this.members != undefined)
                this.remainingFieldsOrProperties = this.members.map(m => m.stringify(sc.variables)).join(".");
        }

        this.declare(sc.variables);
    }
}

// ---- DateValueProvider (`@[d:2020-01-01]`) --------------------------------------------------------------

/** A literal or "now" date (empty ⇒ `Clock.now`). The expression goes through the filter-value
 *  converters, exactly as Signum's `FilterValueConverter.Parse(…, typeof(DateTime?))` does — so it is
 *  either an ISO PlainDateTime or a SMART DATE (`yyyy/mm/-1 00:00:00`), re-resolved on every render. */
export class DateValueProvider extends ValueProviderBase {
    private dateTimeExpression: string | undefined;

    constructor(dateTimeExpression: string, tp: ITemplateParser) {
        super();
        this.dateTimeExpression = dateTimeExpression === "" ? undefined : dateTimeExpression;
        try {
            this.getValue(null!);
        } catch (e) {
            tp.addError(false, `Invalid expression ${dateTimeExpression}: ${(e as Error).message}`);
        }
    }

    override get type(): TypeReference | undefined { return new TypeReference({ typeName: "PlainDateTime", isNullable: true }); }

    override getValue(_p: TemplateParameters): unknown {
        if (this.dateTimeExpression == undefined)
            return Clock.now;
        // The converters answer in the form a filter value takes — an ISO string — so the Temporal is
        // rebuilt here rather than there.
        return Temporal.PlainDateTime.from(parseFilterValue(this.dateTimeExpression, "DateTime", "PlainDateTime") as string);
    }

    override fillQueryTokens(_list: QueryToken[], _forForeach: boolean): void { }

    override toStringInternal(sb: string[], _variables: ScopedDictionary<ValueProviderBase>): void {
        sb.push("d:");
        sb.push(scapeColon(this.dateTimeExpression ?? ""));
    }

    override get format(): string | undefined { return "G"; }

    override equalsProvider(other: ValueProviderBase): boolean {
        return other instanceof DateValueProvider && other.dateTimeExpression === this.dateTimeExpression;
    }

    // `@[d:now+1month]` names no member and no token — nothing a rename could touch.
    override async synchronize(_sc: TemplateSynchronizationContext, _remainingText: string): Promise<void> { }
}

// ---- ConstantValueProvider (`@[42]`, `@["text"]`, `@[null]`) --------------------------------------------

/** The "this is not a constant" sentinel (C# used a `bool TryParse` + `out`). */
const notAConstant = Symbol("notAConstant");

export class ConstantValueProvider extends ValueProviderBase {
    constructor(public readonly value: unknown) { super(); }

    /** Returns `notAConstant` when the text is not a literal. */
    static tryParseConstantValue(valueExpression: string): unknown {
        if (valueExpression.toLowerCase() === "null")
            return null;

        if (/^[+-]?\d+$/.test(valueExpression))
            return Number(valueExpression);

        if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(valueExpression))
            return new Decimal(valueExpression);

        if (valueExpression.length >= 2
            && ((valueExpression.startsWith('"') && valueExpression.endsWith('"'))
                || (valueExpression.startsWith("'") && valueExpression.endsWith("'"))))
            return valueExpression.slice(1, -1);

        return notAConstant;
    }

    override get type(): TypeReference | undefined {
        return typeof this.value === "number" ? new TypeReference({ typeName: "Number" })
            : this.value instanceof Decimal ? new TypeReference({ typeName: "Decimal" })
                : typeof this.value === "string" ? new TypeReference({ typeName: "String" })
                    : undefined;
    }

    override getValue(_p: TemplateParameters): unknown { return this.value; }

    override fillQueryTokens(_list: QueryToken[], _forForeach: boolean): void { }

    override toStringInternal(sb: string[], _variables: ScopedDictionary<ValueProviderBase>): void {
        sb.push(this.value == null ? "null"
            : typeof this.value === "number" ? String(this.value)
                : this.value instanceof Decimal ? this.value.toString()
                    : typeof this.value === "string" ? `"${this.value}"`
                        : String(this.value));
    }

    override get format(): string | undefined { return undefined; }

    override equalsProvider(other: ValueProviderBase): boolean {
        return other instanceof ConstantValueProvider && other.value === this.value;
    }

    // A literal. Nothing to rename.
    override async synchronize(_sc: TemplateSynchronizationContext, _remainingText: string): Promise<void> { }
}

// ---- ContinueValueProvider (`@[$line.Product]` inside `@foreach[m:Lines] as $line`) ---------------------

export class ContinueValueProvider extends ValueProviderBase {
    private members: MemberWithArguments[] | undefined;

    constructor(private fieldOrPropertyChain: string | undefined, private readonly parent: ValueProviderBase, tp: ITemplateParser) {
        super();
        this.members = getMembers(fieldOrPropertyChain, tp);
    }

    private parentType(): Type<BaseEntity> | undefined {
        const t = this.parent.type;
        if (t == undefined)
            return undefined;
        // A @foreach's provider yields the COLLECTION; a `$var` off it is one ELEMENT.
        return t.getFunction();
    }

    override getValue(p: TemplateParameters): unknown {
        const variable = this.parent.variable!;
        if (!p.runtimeVariables.has(variable))
            throw new Error(`Variable ${variable} not found`);

        return walk(this.members, p.runtimeVariables.tryGet(variable), p, variable + "." + (this.fieldOrPropertyChain ?? ""));
    }

    override get format(): string | undefined { return formatOf(this.type); }

    override get type(): TypeReference | undefined {
        if (this.members == undefined || this.members.length === 0)
            return this.parent.type;
        return chainType(this.parentType(), this.members);
    }

    override fillQueryTokens(list: QueryToken[], _forForeach: boolean): void {
        for (const m of this.members ?? [])
            for (const a of m.args ?? [])
                a.fillQueryTokens(list, false);
    }

    override toStringInternal(sb: string[], variables: ScopedDictionary<ValueProviderBase>): void {
        sb.push(this.parent.variable ?? "");
        sb.push(".");
        sb.push(this.members == undefined ? this.fieldOrPropertyChain ?? "" : this.members.map(a => a.stringify(variables)).join("."));
    }

    override equalsProvider(other: ValueProviderBase): boolean {
        return other instanceof ContinueValueProvider
            && other.fieldOrPropertyChain === this.fieldOrPropertyChain
            && other.parent.equalsProvider(this.parent);
    }

    // `$d.Member` — a member chain off whatever the PARENT provider yields, so the rename is asked of that
    // type rather than of the model.
    override async synchronize(sc: TemplateSynchronizationContext, _remainingText: string): Promise<void> {
        if (this.members == undefined && this.fieldOrPropertyChain != undefined) {
            this.members = await sc.getMembers(this.fieldOrPropertyChain, this.parentType());

            if (this.members != undefined)
                this.fieldOrPropertyChain = this.members.map(m => m.stringify(sc.variables)).join(".");
        }

        this.declare(sc.variables);
    }
}

// ---- constant parsing -----------------------------------------------------------------------------------

/** Parse a template comparison's right-hand TEXT into a value of `type`; `|` separates a list. */
export function parseConstant(valueString: string, type: TypeReference, isList: boolean): unknown {
    if (isList)
        return valueString.split("|").map(v => parseConstant(v.trim(), type, false));

    if (valueString === "")
        return null;

    const e = type.getEnum();
    if (e != undefined) {
        // altea enums: the WIRE / template form is the member NAME, the in-memory value the ordinal.
        const value = (e as Record<string, unknown>)[valueString];
        if (value == undefined)
            throw new Error(`'${valueString}' is not a member of ${type.getTypeName()}`);
        return value;
    }

    switch (type.typeName) {
        case "Boolean": return valueString.toLowerCase() === "true";
        case "Number": return Number(valueString);
        case "Decimal": return new Decimal(valueString);
        case "PlainDate": return Temporal.PlainDate.from(valueString);
        case "PlainDateTime": return Temporal.PlainDateTime.from(valueString);
        case "PlainTime": return Temporal.PlainTime.from(valueString);
        case "Duration": return Temporal.Duration.from(valueString);
        default: return valueString;
    }
}

// ---- small helpers --------------------------------------------------------------------------------------

function beforeDot(s: string): string | undefined {
    const at = s.indexOf(".");
    return at < 0 ? undefined : s.slice(0, at);
}

function afterDot(s: string): string | undefined {
    const at = s.indexOf(".");
    return at < 0 ? undefined : s.slice(at + 1);
}

/** A registered entity/model/enum type by its (clean or class) name — the root of an `@[n:…]` chain.
 *  An ENUM resolves to its object, which is not a Function; the caller treats it as an enum container. */
function tryResolveTypeByName(name: string): Type<BaseEntity> | undefined {
    const ctor = resolveType(name);
    if (ctor != undefined)
        return isModifiableType(ctor) ? ctor : undefined;
    return resolveEnum(name) as Type<BaseEntity> | undefined;
}

/** The explicit `@format` when the reference is a reflected
 *  FieldInfo, else the value type's default (a decimal's "N2"). */
export function formatOf(tr: TypeReference | undefined): string | undefined {
    return (tr as FieldInfo | undefined)?.format ?? defaultFormat(tr);
}

/** Print a value the way a template should. */
export function formatTemplateValue(value: unknown, format: string | undefined, culture: string, type: TypeReference | undefined): string {
    if (value == null)
        return "";

    // A collection is joined by comma, so an in-memory collection reads like the SeparatedByComma of a
    // query token; use @foreach to lay one out per line.
    if (Array.isArray(value))
        return value.map(e => formatTemplateValue(e, format, culture, type?.elementType ?? type)).join(", ");

    const e = type?.getEnum();
    if (e != undefined)
        return Enum.niceName(e as never, value as never);

    if (value instanceof Temporal.PlainDate || value instanceof Temporal.PlainDateTime || value instanceof Temporal.PlainTime)
        return formatTemporal(value, format, culture);

    if (value instanceof Decimal)
        return formatDecimal(value, format, culture);

    if (typeof value === "number")
        return formatDecimal(new Decimal(value), format, culture);

    if (value instanceof Entity)
        return (value as BaseEntity).toString();

    return String(value);
}

function formatTemporal(value: Temporal.PlainDate | Temporal.PlainDateTime | Temporal.PlainTime, format: string | undefined, culture: string): string {
    const loc = culture === "" ? undefined : culture;
    switch (format) {
        case "d": return value.toLocaleString(loc, { dateStyle: "short" });
        case "D": return value.toLocaleString(loc, { dateStyle: "long" });
        case "t": return value.toLocaleString(loc, { timeStyle: "short" });
        case "T": return value.toLocaleString(loc, { timeStyle: "medium" });
        case "G": return value.toLocaleString(loc, { dateStyle: "short", timeStyle: "medium" });
        case "g": return value.toLocaleString(loc, { dateStyle: "short", timeStyle: "short" });
        default: return value.toLocaleString(loc);
    }
}

// The numeric formats are the subset the UI itself supports: "N<digits>" / "C<digits>" / "P<digits>" / a
// plain digit count, falling back to the culture's default.
function formatDecimal(value: Decimal, format: string | undefined, culture: string): string {
    const loc = culture === "" ? CultureInfo.currentCulture() : culture;
    const num = value.toNumber();

    if (format != undefined) {
        const m = /^([NCPncp]?)(\d*)$/.exec(format);
        if (m != null) {
            const digits = m[2] === "" ? undefined : Number(m[2]);
            const style = m[1].toUpperCase();
            const options: Intl.NumberFormatOptions = {
                minimumFractionDigits: digits,
                maximumFractionDigits: digits,
            };
            if (style === "P") options.style = "percent";
            return new Intl.NumberFormat(loc, options).format(num);
        }
    }

    return new Intl.NumberFormat(loc).format(num);
}

/** Re-exported so callers do not need the query-name helper's own module. */
export { getKey as queryKeyOf };
