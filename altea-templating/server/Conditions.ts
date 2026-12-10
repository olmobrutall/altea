import type { QueryToken } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import { FilterOperationKeys } from "@altea/altea/server/dynamicQuery/requests";
import { ResultTable } from "@altea/altea/server/dynamicQuery/resultTable";
import {
    ValueProviderBase, TokenValueProvider, parseConstant, type TemplateParameters, type ITemplateParser,
} from "./ValueProviders";
import {
    compareInMemory, ScopedDictionary, toStringOperation, parseCondition, indexOfTopLevel, indexOfClosingParenthesis,
} from "./TemplateUtils";
// TYPE-only, for the same reason ValueProviders takes it that way: TemplateSync imports this module.
import type { TemplateSynchronizationContext } from "./TemplateSync";

// Port of Signum.Templating's Conditions.cs — see port/Templating.md.
//
// The boolean expression inside an `@if[…]` bracket: `A && B`, `A || B`, `Token op Value`, a quantifier
// over a collection, or a bare truthiness test. A comparison is evaluated in memory
// (TemplateUtils.compareInMemory), not through a compiled expression tree.

export abstract class ConditionBase {
    abstract clone(): ConditionBase;

    abstract fillQueryTokens(tokens: QueryToken[]): void;

    /**
     * Repair the tokens this condition names — Signum's `Synchronize`.
     *
     * `remainingText` is the construct the condition came from (`@if[]`, `@elseif[]`), printed
     * after the token so whoever answers the prompt can see it.
     */
    abstract synchronize(sc: TemplateSynchronizationContext, remainingText: string): Promise<void>;

    abstract evaluate(p: TemplateParameters): boolean;

    abstract declare(variables: ScopedDictionary<ValueProviderBase>): void;

    abstract toStringInternal(sb: string[], variables: ScopedDictionary<ValueProviderBase>): void;

    toStringBrackets(sb: string[], variables: ScopedDictionary<ValueProviderBase>): void {
        sb.push("[");
        this.toStringInternal(sb, variables);
        sb.push("]");
    }

    stringify(variables: ScopedDictionary<ValueProviderBase>): string {
        const sb: string[] = [];
        this.toStringBrackets(sb, variables);
        return sb.join("");
    }

    toString(): string {
        return this.stringify(new ScopedDictionary<ValueProviderBase>(undefined));
    }
}

export type QuantifierKind = "Any" | "All";

// How the elements of the collection reach the template. A model collection is simply there; a query one
// has to be asked for, either by joining it in (Element, which multiplies the rows) or as a correlated
// sub-query (Nested, which keeps one row and a nested table).
export type QuantifierStrategy = "InMemory" | "Element" | "Nested";

// A quantifier over a collection, written as a lambda so that its body can speak about the element:
//
//     @if[m:Entity.Lines.Any($l => $l.Discount > 0)]
//     @if[Lines.AnyElement($l => $l.Discount > 0 || $l.Discount < 0)]
//     @if[Lines.AllNested($l => $l.Discount != null)]
//
// Unlike a comparison it answers about the collection as a whole, so it can be combined with other
// conditions.
export class ConditionQuantifier extends ConditionBase {
    constructor(
        public readonly kind: QuantifierKind,
        public readonly strategy: QuantifierStrategy,
        public readonly collection: ValueProviderBase | undefined,
        public readonly body: ConditionBase | undefined,
    ) { super(); }

    static readonly quantifierRegex: RegExp = /^(?<token>.+?)\.(?<kind>Any|All)(?<strategy>Element|Nested)?\s*\(/;

    /** Parses "Collection.AnyElement($l => ...)". Returns undefined when the expression is not a quantifier
     *  at all, so that the caller can go on trying a plain comparison. */
    static tryParse(expr: string, parser: ITemplateParser): ConditionQuantifier | undefined {
        const m = ConditionQuantifier.quantifierRegex.exec(expr);
        if (m == null)
            return undefined;

        const open = m.index + m[0].length - 1;
        const close = indexOfClosingParenthesis(expr, open);

        // Only a quantifier that spans the whole condition; anything else is a comparison that happens to
        // contain the word Any, and belongs to the regular path.
        if (close !== expr.length - 1)
            return undefined;

        const kindText = m.groups!["kind"];
        const strategyText = m.groups!["strategy"] ?? "";
        const kind: QuantifierKind = kindText === "All" ? "All" : "Any";
        const strategy: QuantifierStrategy = strategyText === "Element" ? "Element" : strategyText === "Nested" ? "Nested" : "InMemory";

        const inner = expr.slice(open + 1, close).trim();
        const arrow = indexOfTopLevel(inner, "=>");

        if (arrow < 0) {
            parser.addError(false, `'${expr}' needs a lambda, like ${m.groups!["token"]}.${kindText}${strategyText}($l => $l.Something > 0)`);
            return new ConditionQuantifier(kind, strategy, undefined, undefined);
        }

        const parameter = inner.slice(0, arrow).trim();
        const body = inner.slice(arrow + 2).trim();

        if (!/^\$?\w+$/.test(parameter)) {
            parser.addError(false, `'${parameter}' is not a valid parameter name in '${expr}'`);
            return new ConditionQuantifier(kind, strategy, undefined, undefined);
        }

        // The body refers to the element through the parameter, which is a variable like the one @foreach
        // declares, so it is written with a $ whether or not the author typed one.
        const variable = parameter.startsWith("$") ? parameter : "$" + parameter;

        const tokenString = m.groups!["token"].trim();
        const collectionString = strategy === "InMemory" ? tokenString : tokenString + "." + strategy;

        const collection = ValueProviderBase.tryParse(collectionString, variable, parser);

        if (collection != undefined) {
            collection.isForeach = true;

            if (strategy === "InMemory" && collection instanceof TokenValueProvider)
                parser.addError(false, `'${tokenString}' is a query token, so it needs ${kindText}Element or ${kindText}Nested instead of ${kindText}`);

            if (strategy !== "InMemory" && !(collection instanceof TokenValueProvider))
                parser.addError(false, `'${tokenString}' is not a query token, so it needs ${kindText} instead of ${kindText}${strategyText}`);
        }

        // The parameter is only in scope inside the body
        using _ = parser.newVariableScope();

        if (collection != undefined && !parser.variables.has(variable))
            parser.variables.add(variable, collection);

        return new ConditionQuantifier(kind, strategy, collection, parseCondition(body, "", parser));
    }

    override clone(): ConditionBase {
        return new ConditionQuantifier(this.kind, this.strategy, this.collection, this.body?.clone());
    }

    override evaluate(p: TemplateParameters): boolean {
        if (this.collection == undefined || this.body == undefined)
            return false;

        let any = false;
        let all = true;

        this.collection.foreach(p, () => {
            if (this.body!.evaluate(p))
                any = true;
            else
                all = false;
        });

        return this.kind === "Any" ? any : all;
    }

    override declare(_variables: ScopedDictionary<ValueProviderBase>): void { }

    override fillQueryTokens(tokens: QueryToken[]): void {
        this.collection?.fillQueryTokens(tokens, true);
        this.body?.fillQueryTokens(tokens);
    }

    override async synchronize(sc: TemplateSynchronizationContext, remainingText: string): Promise<void> {
        // Synchronizing the collection declares its parameter, so it happens inside the scope: outside, the
        // parameter would leak and clash with a nested quantifier reusing the name.
        const scope = sc.newScope();
        try {
            await this.collection?.synchronize(sc, remainingText);
            await this.body?.synchronize(sc, remainingText);
        } finally {
            scope.dispose();
        }
    }

    override toStringInternal(sb: string[], variables: ScopedDictionary<ValueProviderBase>): void {
        let token = this.collection?.toStringWithoutBrackets(variables) ?? "";

        // The strategy lives in the token while it is parsed and in the name while it is written
        if (this.strategy !== "InMemory" && token.includes("."))
            token = token.slice(0, token.lastIndexOf("."));

        sb.push(token, ".", this.kind);
        if (this.strategy !== "InMemory")
            sb.push(this.strategy);
        sb.push("(", this.collection?.variable ?? "", " => ");

        const scoped = new ScopedDictionary<ValueProviderBase>(variables);
        if (this.collection?.variable != undefined)
            scoped.add(this.collection.variable, this.collection);

        this.body?.toStringInternal(sb, scoped);
        sb.push(")");
    }
}

export class ConditionAnd extends ConditionBase {
    constructor(public readonly leftNode: ConditionBase, public readonly rightNode: ConditionBase) { super(); }

    override clone(): ConditionBase { return new ConditionAnd(this.leftNode, this.rightNode); }

    override evaluate(p: TemplateParameters): boolean {
        return this.leftNode.evaluate(p) && this.rightNode.evaluate(p);
    }

    override declare(_variables: ScopedDictionary<ValueProviderBase>): void { }

    override fillQueryTokens(tokens: QueryToken[]): void {
        this.leftNode.fillQueryTokens(tokens);
        this.rightNode.fillQueryTokens(tokens);
    }

    override toStringInternal(sb: string[], variables: ScopedDictionary<ValueProviderBase>): void {
        this.leftNode.toStringInternal(sb, variables);
        sb.push(" && ");
        this.rightNode.toStringInternal(sb, variables);
    }

    override async synchronize(sc: TemplateSynchronizationContext, remainingText: string): Promise<void> {
        await this.leftNode.synchronize(sc, remainingText);
        await this.rightNode.synchronize(sc, remainingText);
    }
}

export class ConditionOr extends ConditionBase {
    constructor(public readonly leftNode: ConditionBase, public readonly rightNode: ConditionBase) { super(); }

    override clone(): ConditionBase { return new ConditionOr(this.leftNode, this.rightNode); }

    override evaluate(p: TemplateParameters): boolean {
        return this.leftNode.evaluate(p) || this.rightNode.evaluate(p);
    }

    override declare(_variables: ScopedDictionary<ValueProviderBase>): void { }

    override fillQueryTokens(tokens: QueryToken[]): void {
        this.leftNode.fillQueryTokens(tokens);
        this.rightNode.fillQueryTokens(tokens);
    }

    override toStringInternal(sb: string[], variables: ScopedDictionary<ValueProviderBase>): void {
        this.leftNode.toStringInternal(sb, variables);
        sb.push(" || ");
        this.rightNode.toStringInternal(sb, variables);
    }

    override async synchronize(sc: TemplateSynchronizationContext, remainingText: string): Promise<void> {
        await this.leftNode.synchronize(sc, remainingText);
        await this.rightNode.synchronize(sc, remainingText);
    }
}

export class ConditionCompare extends ConditionBase {
    constructor(
        public readonly valueProvider: ValueProviderBase | undefined,
        private operation?: FilterOperationKeys,
        private value?: string,
        addError?: (fatal: boolean, error: string) => void,
    ) {
        super();
        if (this.operation != undefined && this.value != undefined && addError != undefined)
            this.valueProvider?.validateConditionValue(this.value, this.operation, addError);
    }

    override clone(): ConditionBase {
        return new ConditionCompare(this.valueProvider, this.operation, this.value);
    }

    override fillQueryTokens(tokens: QueryToken[]): void {
        this.valueProvider!.fillQueryTokens(tokens, false);
    }

    override evaluate(p: TemplateParameters): boolean {
        let obj = this.valueProvider!.getValue(p);

        if (this.operation == undefined)
            return ConditionCompare.toBool(obj);

        const isList = this.operation === FilterOperationKeys.IsIn || this.operation === FilterOperationKeys.IsNotIn;
        let parsed = this.parsedValue(isList);

        // null can not be written in a condition, only nothing (@if[Name!=]), so for a string nothing has
        // to mean both: a name that is null is as empty as one that is "". A member of unknown type is
        // compared as written, which is as a string.
        const type = this.valueProvider!.type;
        if (type == undefined || type.typeName === "String") {
            obj ??= "";
            parsed ??= "";
        }

        return compareInMemory(this.operation, obj, parsed);
    }

    /** The comparison's right-hand text as a value of the provider's type.
     *
     *  The type is UNKNOWN for a member of a non-reflected model (a plain-shape EmailModel), in which case
     *  the text is compared as written — which is what `@if[m:state=Shipped]` means. */
    private parsedValue(isList: boolean): unknown {
        const type = this.valueProvider!.type;
        if (type == undefined)
            return isList ? this.value!.split("|").map(v => v.trim()) : this.value!;

        return parseConstant(this.value!, type, isList);
    }

    /** `null`, `0`, `""` and `false` are false; everything else is true. */
    static toBool(obj: unknown): boolean {
        if (obj == null)
            return false;
        if (typeof obj === "boolean")
            return obj;
        if (typeof obj === "string")
            return obj !== "";
        // A whole query result: true when it found something, so `@if[Query]` reads as "are there any".
        if (obj instanceof ResultTable)
            return obj.rows.length > 0;
        return true;
    }

    override declare(variables: ScopedDictionary<ValueProviderBase>): void {
        this.valueProvider!.declare(variables);
    }

    override toStringInternal(sb: string[], variables: ScopedDictionary<ValueProviderBase>): void {
        this.valueProvider!.toStringInternal(sb, variables);
        if (this.operation != undefined)
            sb.push(toStringOperation(this.operation) + (this.value ?? ""));
    }

    override toStringBrackets(sb: string[], variables: ScopedDictionary<ValueProviderBase>): void {
        sb.push("[");
        this.toStringInternal(sb, variables);
        sb.push("]");
        if (this.valueProvider!.variable != undefined && this.valueProvider!.variable !== "")
            sb.push(" as " + this.valueProvider!.variable);
    }

    // A condition's token MAY be Any/All: `@if[Details.Any.Product = X]` is exactly what those are for,
    // which is why this is the one caller that passes `canAny`. The value is left alone — a FilterValue
    // rename has its own bucket and its own walk, over the stored filters rather than the body text.
    override async synchronize(sc: TemplateSynchronizationContext, remainingText: string): Promise<void> {
        if (this.valueProvider instanceof TokenValueProvider)
            await sc.synchronizeToken(this.valueProvider.parsedToken, remainingText, true);
        else
            await this.valueProvider?.synchronize(sc, remainingText);

        this.declare(sc.variables);
    }
}
