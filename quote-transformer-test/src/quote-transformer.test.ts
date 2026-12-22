import { describe, test } from "vitest";
import * as assert from 'node:assert/strict';
import { transformSource, normalize } from './transform-utils';

// Header already includes ExParam so it won't be modified by the transformer,
// keeping it out of the expected strings for assertSimpleTransform.
const HEADER = `import { ExLambda, Quoted, ExParam } from "quote-transformer/quoted";
function test<T extends Function>(exp: Quoted<T>): T {
    return exp();
}
function asQuoted<T extends Function>(exp: Quoted<T>): Quoted<T> {
    return exp;
}
`;

let cachedPrintedHeader: string | null = null;
function getPrintedHeader(): string {
    if (cachedPrintedHeader === null)
        cachedPrintedHeader = transformSource(HEADER);
    return cachedPrintedHeader;
}

function assertSimpleTransform(input: string, expected: string): void {
    const result = transformSource(HEADER + input);
    const headerNorm = normalize(getPrintedHeader());
    // A registration-bearing file emits one `const __fileInfo = new FileInfo(...)`
    // (e.g. msg() containers get registerObject'd). Remove that deterministic
    // declaration wherever it lands so HEADER stays the prefix; the trailing
    // __fileInfo.register*(...) calls remain part of the asserted body.
    const fileInfoDecl = `const __fileInfo = { packageName: "quote-test", fileName: "__test__.ts" };`;
    const resultNorm = normalize(normalize(result).replace(fileInfoDecl, ''));
    assert.strictEqual(resultNorm.startsWith(headerNorm), true);
    const body = resultNorm.slice(headerNorm.length).trim();
    assert.strictEqual(body, normalize(expected));
}

function assertFullTransform(input: string, expected: string): void {
    assert.strictEqual(normalize(transformSource(input)), normalize(expected));
}

describe('quote-transformer', () => {

    test('simple addition', () => {
        assertSimpleTransform(
            `test(q((a: number) => a + 1));`,
            `test(Object.assign((a: number) => a + 1, {
    __quoted: () => ((a: ExParam) => ["=>", [a], ["+", a, ["c", 1]]])(["p", "a"])
}));`
        );
    });

    test('property access chain', () => {
        assertSimpleTransform(
            `test(q((a: { name: string }) => a.name.length));`,
            `test(Object.assign((a: { name: string }) => a.name.length, {
    __quoted: () => ((a: ExParam) => ["=>", [a], [".", [".", a, "name"], "length"]])(["p", "a"])
}));`
        );
    });

    test('unary minus and equality', () => {
        assertSimpleTransform(
            `test(q((a: number) => a - (-a) == 0));`,
            `test(Object.assign((a: number) => a - (-a) == 0, {
    __quoted: () => ((a: ExParam) => ["=>", [a], ["==", ["-", a, ["-u", a]], ["c", 0]]])(["p", "a"])
}));`
        );
    });

    test('curried lambda', () => {
        assertSimpleTransform(
            `test(q((a: number) => (b: number) => a + b));`,
            `test(Object.assign((a: number) => (b: number) => a + b, {
    __quoted: () => ((a: ExParam) => ["=>", [a], ((b: ExParam) => ["=>", [b], ["+", a, b]])(["p", "b"])])(["p", "a"])
}));`
        );
    });

    test('array literal', () => {
        assertSimpleTransform(
            `test(q((a: number) => [a, a]));`,
            `test(Object.assign((a: number) => [a, a], {
    __quoted: () => ((a: ExParam) => ["=>", [a], ["[]", [a, a]]])(["p", "a"])
}));`
        );
    });

    test('element access', () => {
        assertSimpleTransform(
            `test(q((a: number[]) => a[0]));`,
            `test(Object.assign((a: number[]) => a[0], {
    __quoted: () => ((a: ExParam) => ["=>", [a], ["[i]", a, ["c", 0]]])(["p", "a"])
}));`
        );
    });

    test('object literal', () => {
        assertSimpleTransform(
            `test(q((a: number) => ({ a, b: a })));`,
            `test(Object.assign((a: number) => ({ a, b: a }), {
    __quoted: () => ((a: ExParam) => ["=>", [a], ["{}", {
                a: a,
                b: a
            }]])(["p", "a"])
}));`
        );
    });

    test('returned from a function declared to return a Quoted', () => {
        assertSimpleTransform(
            `function f(): Quoted<(a: number) => number> {
    return q((a: number) => a + 1);
}`,
            `function f(): Quoted<(a: number) => number> {
    return Object.assign((a: number) => a + 1, {
        __quoted: () => ((a: ExParam) => ["=>", [a], ["+", a, ["c", 1]]])(["p", "a"])
    });
}`
        );
    });

    test('returned from a function NOT declared to return a Quoted is not transformed', () => {
        assertSimpleTransform(
            `function f(): (a: number) => number {
    return (a: number) => a + 1;
}`,
            `function f(): (a: number) => number {
    return (a: number) => a + 1;
}`
        );
    });

    test('ternary', () => {
        assertSimpleTransform(
            `test(q((a: number) => a > 0 ? a : -a));`,
            `test(Object.assign((a: number) => a > 0 ? a : -a, {
    __quoted: () => ((a: ExParam) => ["=>", [a], ["?:", [">", a, ["c", 0]], a, ["-u", a]]])(["p", "a"])
}));`
        );
    });

    test('post-increment cannot be quoted: the lambda is left plain, and reported', () => {
        assertSimpleTransform(
            `test(q((a: number) => a++));`,
            `test((a: number) => a++);`
        );
    });

    test('nested call', () => {
        assertSimpleTransform(
            `test(q((a: number) => test(q((b: number) => a + b))));`,
            `test(Object.assign((a: number) => test(Object.assign((b: number) => a + b, { __quoted: () => ((b: ExParam) => ["=>", [b], ["+", ["c", a], b]])(["p", "b"]) })), {
    __quoted: () => ((a: ExParam) => ["=>", [a], ["()", ["c", test], [((b: ExParam) => ["=>", [b], ["+", a, b]])(["p", "b"])]]])(["p", "a"])
}));`
        );
    });

    // The inner lambda carries a tree of its own, where the outer parameter is a captured value; the outer
    // tree reads through the inner `q` and has the lambda itself.
    test('nested Quoted call does not inject Object.assign into the outer tree', () => {
        assertSimpleTransform(
            `test(q((a: number) => asQuoted(q((b: number) => b == a))));`,
            `test(Object.assign((a: number) => asQuoted(Object.assign((b: number) => b == a, { __quoted: () => ((b: ExParam) => ["=>", [b], ["==", b, ["c", a]]])(["p", "b"]) })), {
    __quoted: () => ((a: ExParam) => ["=>", [a], ["()", ["c", asQuoted], [((b: ExParam) => ["=>", [b], ["==", b, a]])(["p", "b"])]]])(["p", "a"])
}));`
        );
    });

    test('variable declaration with Quoted type', () => {
        assertSimpleTransform(
            `var nonEmpty: Quoted<(a: string) => boolean> = q((a: string) => a.length > 0);`,
            `var nonEmpty: Quoted<(a: string) => boolean> = Object.assign((a: string) => a.length > 0, {
    __quoted: () => ((a: ExParam) => ["=>", [a], [">", [".", a, "length"], ["c", 0]]])(["p", "a"])
});`
        );
    });

    test('reassignment to Quoted-typed variable', () => {
        assertSimpleTransform(
            `var nonEmpty: Quoted<(a: string) => boolean>;
nonEmpty = q((a: string) => a.length > 0 && a != "");`,
            `var nonEmpty: Quoted<(a: string) => boolean>;
nonEmpty = Object.assign((a: string) => a.length > 0 && a != "", {
    __quoted: () => ((a: ExParam) => ["=>", [a], ["&&", [">", [".", a, "length"], ["c", 0]], ["!=", a, ["c", ""]]]])(["p", "a"])
});`
        );
    });

    test('quoted method decorator generates ExLambda arg', () => {
        assertSimpleTransform(
            `export function quoted(exp?: () => ExLambda) {
    return function (value: any, context: ClassMethodDecoratorContext) { return value; };
}
class Person {
    dateOfBirth!: Date;
    @quoted()
    isOld(): boolean {
        return this.dateOfBirth.getFullYear() < 1950;
    }
    @quoted()
    static isMillenialYear(y: number): boolean {
        return 1981 <= y && y <= 1996;
    }
}`,
            `export function quoted(exp?: () => ExLambda) {
    return function (value: any, context: ClassMethodDecoratorContext) { return value; };
}
class Person {
    dateOfBirth!: Date;
    @quoted(() => ((_this: ExParam) => ["=>", [_this], ["<", ["()", [".", [".", _this, "dateOfBirth"], "getFullYear"], []], ["c", 1950]]])(["p", "_this"]))
    isOld(): boolean {
        return this.dateOfBirth.getFullYear() < 1950;
    }
    @quoted(() => ((y: ExParam) => ["=>", [y], ["&&", ["<=", ["c", 1981], y], ["<=", y, ["c", 1996]]]])(["p", "y"]))
    static isMillenialYear(y: number): boolean {
        return 1981 <= y && y <= 1996;
    }
}`
        );
    });

    // `@quoted(<lambda>)` — the expression written out because the BODY diverges from it (a null-guarded
    // in-memory implementation whose SQL counterpart is the plain formula). The lambda is REPLACED by the
    // quoted tree, and the body is left exactly as written — in particular it need not be a single return.
    test('quoted method decorator with an explicit expression replaces it and leaves the body alone', () => {
        assertSimpleTransform(
            `export function quoted(exp?: any) {
    return function (value: any, context: ClassMethodDecoratorContext) { return value; };
}
class Person {
    dateOfBirth!: Date;
    @quoted(function (this: Person) { return this.dateOfBirth.getFullYear() < 1950; })
    isOld(): boolean {
        if (this.dateOfBirth == null)
            return false;
        return this.dateOfBirth.getFullYear() < 1950;
    }
}`,
            `export function quoted(exp?: any) {
    return function (value: any, context: ClassMethodDecoratorContext) { return value; };
}
class Person {
    dateOfBirth!: Date;
    @quoted(() => ((_this: ExParam) => ["=>", [_this], ["<", ["()", [".", [".", _this, "dateOfBirth"], "getFullYear"], []], ["c", 1950]]])(["p", "_this"]))
    isOld(): boolean {
        if (this.dateOfBirth == null)
            return false;
        return this.dateOfBirth.getFullYear() < 1950;
    }
}`
        );
    });

    test('q of a function expression quotes its one return, with this as the first parameter', () => {
        assertSimpleTransform(
            `interface Person { dateOfBirth: Date; }
Person.prototype.isMillenial = q(function (this: Person) {
    return 1981 <= this.dateOfBirth.getFullYear() && this.dateOfBirth.getFullYear() <= 1996;
});`,
            `interface Person { dateOfBirth: Date; }
Person.prototype.isMillenial = Object.assign(function (this: Person) {
    return 1981 <= this.dateOfBirth.getFullYear() && this.dateOfBirth.getFullYear() <= 1996;
}, { __quoted: () => ((_this: ExParam) => ["=>", [_this], ["&&", ["<=", ["c", 1981], ["()", [".", [".", _this, "dateOfBirth"], "getFullYear"], []]], ["<=", ["()", [".", [".", _this, "dateOfBirth"], "getFullYear"], []], ["c", 1996]]]])(["p", "_this"]) });`
        );
    });

    // `q(fn, expression)`: fn is what runs and keeps whatever guards its body needs; the second argument is
    // quoted and REMOVED, leaving its line breaks behind.
    test('q with two arguments quotes the second and keeps the first', () => {
        assertSimpleTransform(
            `interface Person { dateOfBirth: Date; }
Person.prototype.isMillenial = q(function (this: Person) {
    if (this.dateOfBirth == null)
        return false;
    return this.dateOfBirth.getFullYear() >= 1981;
}, function (this: Person) {
    return this.dateOfBirth.getFullYear() >= 1981;
});`,
            `interface Person { dateOfBirth: Date; }
Person.prototype.isMillenial = Object.assign(function (this: Person) {
    if (this.dateOfBirth == null)
        return false;
    return this.dateOfBirth.getFullYear() >= 1981;
}, { __quoted: () => ((_this: ExParam) => ["=>", [_this], [">=", ["()", [".", [".", _this, "dateOfBirth"], "getFullYear"], []], ["c", 1981]]])(["p", "_this"]) })

;`
        );
    });

    test('what runs keeps its own quoted lambdas, and the tree reads through them', () => {
        assertSimpleTransform(
            `const big = q((a: { items: { n: number }[] }) => test(q((b: number) => b > 1)));`,
            `const big = Object.assign((a: { items: { n: number }[] }) => test(Object.assign((b: number) => b > 1, { __quoted: () => ((b: ExParam) => ["=>", [b], [">", b, ["c", 1]]])(["p", "b"]) })), { __quoted: () => ((a: ExParam) => ["=>", [a], ["()", ["c", test], [((b: ExParam) => ["=>", [b], [">", b, ["c", 1]]])(["p", "b"])]]])(["p", "a"]) });`
        );
    });

    test('does not add an ExParam import (type-only, erased at JS emit)', () => {
        // The quote body's `(a: ExParam) =>` is a type annotation only; it is
        // stripped when tsc emits JS, so the transformer intentionally leaves the
        // import list untouched rather than adding dead-weight ExParam.
        assertFullTransform(
            `import { ExLambda, Quoted } from "quote-transformer/quoted";
function test<T extends Function>(exp: Quoted<T>): T { return exp(); }
test(q((a: number) => a + 1));`,
            `import { ExLambda, Quoted } from "quote-transformer/quoted";
function test<T extends Function>(exp: Quoted<T>): T { return exp(); }
test(Object.assign((a: number) => a + 1, {
    __quoted: () => ((a: ExParam) => ["=>", [a], ["+", a, ["c", 1]]])(["p", "a"])
}));`
        );
    });

});

describe('msg() localization transform', () => {
    const MSG_DECL = `function msg(desc?: string, member?: string, module?: string): any { return null; }\n`;

    test('msg() injects member and module from const object at module scope', () => {
        assertSimpleTransform(
            MSG_DECL +
            `const ValidationMessage = {
    _0IsNotSet: msg(),
    BeNotNull: msg(),
};`,
            MSG_DECL +
            `const ValidationMessage = {
    _0IsNotSet: msg(undefined, "_0IsNotSet", "ValidationMessage"),
    BeNotNull: msg(undefined, "BeNotNull", "ValidationMessage"),
};
registerObject(ValidationMessage, "ValidationMessage", __fileInfo);`
        );
    });

    test('msg(desc) preserves explicit desc and still injects member and module', () => {
        assertSimpleTransform(
            MSG_DECL +
            `const ValidationMessage = {
    _0HasMoreThan1DecimalPlaces: msg("{0} has more than {1} decimal places"),
};`,
            MSG_DECL +
            `const ValidationMessage = {
    _0HasMoreThan1DecimalPlaces: msg("{0} has more than {1} decimal places", "_0HasMoreThan1DecimalPlaces", "ValidationMessage"),
};
registerObject(ValidationMessage, "ValidationMessage", __fileInfo);`
        );
    });

    test('msg() inside a function is not transformed', () => {
        assertSimpleTransform(
            MSG_DECL +
            `function setup() {
    const ValidationMessage = { _0IsNotSet: msg() };
}`,
            MSG_DECL +
            `function setup() {
    const ValidationMessage = { _0IsNotSet: msg() };
}`
        );
    });

    test('msg() in a let binding is not transformed', () => {
        assertSimpleTransform(
            MSG_DECL +
            `let ValidationMessage = { _0IsNotSet: msg() };`,
            MSG_DECL +
            `let ValidationMessage = { _0IsNotSet: msg() };`
        );
    });

    test('non-msg calls inside const object are not transformed', () => {
        assertSimpleTransform(
            MSG_DECL +
            `const ValidationMessage = { _0IsNotSet: other() };`,
            MSG_DECL +
            `const ValidationMessage = { _0IsNotSet: other() };`
        );
    });

    test('msg() inside a namespace injects member and module and registers the namespace', () => {
        assertSimpleTransform(
            MSG_DECL +
            `export namespace UserMessage {
    export const UserIsNotActive: any = msg();
}`,
            MSG_DECL +
            `export namespace UserMessage {
    export const UserIsNotActive: any = msg(undefined, "UserIsNotActive", "UserMessage");
}
registerObject(UserMessage, "UserMessage", __fileInfo);`
        );
    });
});

describe('init() symbol-declaration transform', () => {
    // Minimal Symbol hierarchy. The class is picked by the NAME of the declared type:
    // ExecuteSymbol/… stand for OperationSymbol (the class extending Symbol), which is
    // emitted as the value ref passed to init(). Declared inline here, so it's already in
    // scope — no value-import is injected (that only happens for imported Symbol classes).
    const SYM_DECL =
        `function init<S>(): S;\n` +
        `function init(...args: any[]): any { return null; }\n` +
        `class Symbol { key: string; }\n` +
        `class OperationSymbol extends Symbol { }\n` +
        `interface ExecuteSymbol<T> extends OperationSymbol { _execute_: T; }\n` +
        `interface DeleteSymbol<T> extends OperationSymbol { _delete_: T; }\n` +
        `interface ConstructSymbol<T> extends OperationSymbol { _construct_: T; }\n` +
        `class UserEntity { id: number; }\n`;

    test('init() injects the Symbol class + key + __fileInfo for each namespace member', () => {
        assertSimpleTransform(
            SYM_DECL +
            `export namespace UserOperation {
    export const Create: ConstructSymbol<UserEntity> = init();
    export const Save: ExecuteSymbol<UserEntity> = init();
    export const Delete: DeleteSymbol<UserEntity> = init();
}`,
            SYM_DECL +
            `export namespace UserOperation {
    export const Create: ConstructSymbol<UserEntity> = init(OperationSymbol, "UserOperation.Create", __fileInfo);
    export const Save: ExecuteSymbol<UserEntity> = init(OperationSymbol, "UserOperation.Save", __fileInfo);
    export const Delete: DeleteSymbol<UserEntity> = init(OperationSymbol, "UserOperation.Delete", __fileInfo);
}`
        );
    });

    test('init() without a Symbol-typed annotation is left untouched', () => {
        assertSimpleTransform(
            SYM_DECL +
            `export namespace UserOperation {
    export const Loose = init();
}`,
            SYM_DECL +
            `export namespace UserOperation {
    export const Loose = init();
}`
        );
    });

    test('init() outside a namespace is left untouched', () => {
        assertSimpleTransform(
            SYM_DECL +
            `export const Save: ExecuteSymbol<UserEntity> = init();`,
            SYM_DECL +
            `export const Save: ExecuteSymbol<UserEntity> = init();`
        );
    });
});

describe('constructor arguments', () => {

    test('a quoted arrow passed to a constructor', () => {
        const result = transformSource(HEADER + `
class Holder<T extends Function> { constructor(readonly exp: Quoted<T>, readonly plain: T) { } }
new Holder(q((a: { name: string }) => a.name), (b: { name: string }) => { return b.name; });`);
        const body = normalize(result).slice(normalize(getPrintedHeader()).length);
        assert.match(body, /new Holder\(Object\.assign\(\(a: \{\s*name: string;?\s*\}\) => a\.name, \{\s*__quoted:/);
        assert.doesNotMatch(body, /Object\.assign\(\(b:/, "a block body stays a plain arrow");
    });
});
