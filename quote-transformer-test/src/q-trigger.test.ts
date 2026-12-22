import { describe, test } from "vitest";
import * as assert from 'node:assert/strict';
import * as path from 'path';
import * as ts from 'typescript';
import transformerFactory from 'quote-transformer';
import { transformWithDiagnostics, normalize } from './transform-utils';

const HEADER = `import { Quoted, ExParam } from "quote-transformer/quoted";
declare function filter<T>(predicate: Quoted<(a: T) => boolean>): void;
`;

function run(source: string) {
    const { output, diagnostics } = transformWithDiagnostics(HEADER + source);
    return { body: normalize(output).slice(normalize(HEADER).length).trim(), diagnostics };
}

describe("q(...) is the only thing that quotes", () => {

    test("q(lambda) becomes the lambda carrying its tree", () => {
        const { body, diagnostics } = run(`filter(q((a: { age: number }) => a.age > 18));`);
        assert.deepEqual(diagnostics, []);
        assert.match(body, /^filter\(Object\.assign\(\(a: \{ age: number; \}\) => a\.age > 18, \{ __quoted: \(\) => /);
        assert.doesNotMatch(body, /\bq\(/);
    });

    test("a lambda without q is left alone, whatever it is passed to", () => {
        const { body, diagnostics } = run(`filter((a: { age: number }) => a.age > 18);`);
        assert.deepEqual(diagnostics, []);
        assert.equal(body, `filter((a: { age: number; }) => a.age > 18);`);
    });

    test("a q inside a quoted lambda is part of the outer tree", () => {
        const { body, diagnostics } = run(`declare function any<T>(p: Quoted<(a: T) => boolean>): boolean;
filter(q((a: { age: number }) => any(q((b: { age: number }) => b.age > a.age))));`);
        assert.deepEqual(diagnostics, []);
        assert.equal(body.match(/Object\.assign/g)?.length, 1);
        assert.doesNotMatch(body, /\bq\(/);
    });

    test("q(variable) is an error", () => {
        const { diagnostics } = run(`const adult = (a: { age: number }) => a.age > 18;\nfilter(q(adult));`);
        assert.equal(diagnostics.length, 1);
        assert.equal(diagnostics[0].code, 9876);
        assert.equal(diagnostics[0].text, "q(adult)");
        assert.match(diagnostics[0].message, /takes one lambda written in place/);
    });

    test("q of a function expression, of a call, of nothing, of two arguments: errors", () => {
        for (const call of ["q(function (a: number) { return a > 1; })", "q(make())", "q()", "q((a: number) => a, 1)"]) {
            const { diagnostics } = run(`declare function make(): any;\nconst x = ${call};`);
            assert.equal(diagnostics.length, 1, call);
            assert.equal(diagnostics[0].code, 9876, call);
        }
    });

    test("q of a lambda with a block body is an error", () => {
        const { diagnostics } = run(`filter(q((a: { age: number }) => { return a.age > 18; }));`);
        assert.equal(diagnostics.length, 1);
        assert.equal(diagnostics[0].code, 9876);
    });

    test("a q the file declares itself is not the quote", () => {
        for (const source of [
            `function q(o: object): string { return ""; }\nconst s = q({ a: 1 });`,
            `import { q } from "./queryString";\nconst s = q({ a: 1 });`,
            `function f(q: (o: object) => string) { return q({ a: 1 }); }`,
            `for (const q of [(o: object) => ""]) q({ a: 1 });`,
        ]) {
            const { body, diagnostics } = run(source);
            assert.deepEqual(diagnostics, [], source);
            assert.match(body, /q\(\{ a: 1 \}\)/, source);
        }
    });

    test("a member called q is not the quote", () => {
        const { body, diagnostics } = run(`declare const db: { q(sql: string): void };\ndb.q("select 1");`);
        assert.deepEqual(diagnostics, []);
        assert.match(body, /db\.q\("select 1"\)/);
    });

    test("no type information is asked for", () => {
        const fileName = path.resolve(import.meta.dirname, "..", "__test__.ts");
        const file = ts.createSourceFile(fileName, HEADER + `filter(q((a: { age: number }) => a.age > 18));`, ts.ScriptTarget.ESNext, true);
        const program = { getTypeChecker() { throw new Error("the checker was asked for"); }, getCompilerOptions: () => ({}) } as unknown as ts.Program;
        const transformer = transformerFactory(program, undefined, { ts, addDiagnostic: () => 0 } as any);
        const printed = ts.createPrinter().printFile(ts.transform(file, [transformer]).transformed[0]);
        assert.match(printed, /__quoted/);
    });
});
