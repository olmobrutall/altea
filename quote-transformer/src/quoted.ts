
/**
 * A function that carries its own expression tree. The only way to make one is `q(…)`, which the
 * transformer replaces: `__quoted` is required so that a lambda passed without `q` does not compile.
 */
export type Quoted<T extends Function> = T & {
    __quoted: () => ExLambda;
};

declare global {
    /**
     * Quotes the lambda written as its argument. Never called: the transformer replaces the call.
     *
     * Declared by parameter list and result rather than as one function type: that is what lets the
     * parameter types arrive from where the result goes when that place is optional or a union
     * (`Quoted<…> | string`). A `q` on its own has `unknown` parameters and needs them written out.
     *
     * A function expression with one `return` is quoted the same way, for a member written in terms of
     * `this`: `Person.prototype.isAdult = q(function (this: Person) { return this.age >= 18; })`.
     */
    function q<A extends unknown[], R>(lambda: (...args: A) => R): Quoted<(...args: A) => R>;
    /**
     * `runs` is what executes; `expression` is what is quoted and attached to it. For a body that has to
     * diverge from its expression, typically with the null guards SQL does not need.
     */
    function q<F extends Function>(runs: F, expression: NoInfer<F>): Quoted<F>;
}

export type QuotedEx =
    ExConstant |
    ExUnary |
    ExBinary |
    ExConditional |
    ExProperty |
    ExIndex |
    ExCall |
    ExParam |
    ExLambda |
    ExObject |
    ExArray |
    ExNew |
    ExAs;


export type ExConstant = ["c", unknown];
export type ExUnary = [OpUnary, QuotedEx];
export type ExBinary = [OpBinary, QuotedEx, QuotedEx];
export type ExConditional = ["?:", QuotedEx, QuotedEx, QuotedEx];
export type ExProperty = ["." | "?.", QuotedEx, string];
// Computed element access `obj[index]` (e.g. a Postgres array subscript `arr[i]`).
// The named-member counterpart is ExProperty; here the key is an arbitrary expression.
export type ExIndex = ["[i]", QuotedEx, QuotedEx];
export type ExCall = ["()" | "?.()", QuotedEx, QuotedEx[]];
export type ExParam = ["p", string];
export type ExLambda = ["=>", ExParam[], QuotedEx]
export type ExObject = ["{}", { [name: string]: QuotedEx }];
export type ExArray = ["[]", QuotedEx[]];
export type ExNew = ["new", Function, QuotedEx[]];
export type ExQuote = ["q", QuotedEx];
// `x as T` — the target type carried as a name string (primitive keyword like
// "number"/"string"/"boolean", or an entity/embedded type name resolved via the
// type registry). Consistent with @field's "type is a name string" decision.
export type ExAs = ["as", QuotedEx, string];

export type OpUnary = "+u" | "-u" | "~" | "!";
export type OpBinary =
    "**" |
    "*" | "/" | "%" |
    "+" | "-" |
    "<<" | ">>" | ">>>" |
    "<" | "<=" | ">" | ">=" | "instanceof" |
    "==" | "!=" | "===" | "!==" |
    "&" | "|" | "^" |
    "&&" | "||" |
    "??";
