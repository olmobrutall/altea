import { describe, test } from "vitest";
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { emitSource, transformSource } from 'quote-transformer/transformSource';

const fileName = path.resolve(import.meta.dirname, '..', '__test__.ts');

const SOURCE = `import { Quoted } from "quote-transformer/quoted";
declare function filter(pred: unknown): void;

// kept:   the spacing,   the comment
const   answer = 42 ;

filter(q((p: { age: number }) =>
    p.age > answer));

filter(p => { return true; });
`;

describe("transformSource", () => {

    test("a file with nothing to rewrite comes back as it went in, with no map", () => {
        const text = `const   answer = 42 ;\n// nothing here\n`;
        const result = transformSource(fileName, text);
        assert.equal(result.code, text);
        assert.equal(result.map, null);
        assert.deepEqual(result.errors, []);
    });

    test("only the rewritten node changes; everything else is byte-identical", () => {
        const result = transformSource(fileName, SOURCE, { verify: true });
        assert.equal(result.reprinted, false);

        const before = SOURCE.split("\n"), after = result.code.split("\n");
        assert.equal(after.length, before.length, "the rewrite adds no lines");
        const changed = before.flatMap((line, i) => line === after[i] ? [] : [i + 1]);
        assert.deepEqual(changed, [7, 8], "only the two lines of the quoted lambda");
        assert.match(after[6], /^filter\(Object\.assign\(\(p: \{ age: number \}\) =>$/);
        assert.match(after[7], /^    p\.age > answer, \{ __quoted: \(\) => .*\}\)\);$/);
    });

    test("the map points every line back to its own", () => {
        const map = transformSource(fileName, SOURCE).map!;
        assert.equal(map.version, 3);
        assert.deepEqual(map.sources, [fileName]);
        assert.equal(map.mappings.split(";").length, SOURCE.split("\n").length);
    });

    test("an error carries the line and column of what could not be quoted", () => {
        const result = transformSource(fileName, `declare function each(f: unknown): void;\n\neach(q((p: { age: number }) => p.age++));\n`);
        assert.equal(result.errors.length, 1);
        assert.equal(result.errors[0].code, 9876);
        assert.equal(result.errors[0].line, 3);
    });

    test("statements the rewrite adds do not move the lines after them", () => {
        const text = `import { entity } from "./reflection";\n\n@entity()\nclass Order {\n    name!: string;\n}\n`;
        const result = transformSource(fileName, text, { verify: true });
        assert.equal(result.reprinted, false);
        const after = result.code.split("\n");
        assert.match(after[2], /@entity\(\)$/);
        assert.equal(after[3], "class Order {");
        assert.match(after[4], /^    @field\(\{ typeName: "String" \}\) name!: string;$/);
        assert.match(result.code, /registerType\(Order, "Order"/);
    });

    test("the example file gives the same tokens as the compiler plugin", () => {
        const source = path.resolve(import.meta.dirname, '../examples/codeExamples.source.ts');
        const result = transformSource(source, fs.readFileSync(source, 'utf8'), { verify: true });
        assert.equal(result.reprinted, false);
    });
});

describe("emitSource", () => {

    test("a class keeps its name, decorated or referring to itself", () => {
        const text = `declare const reflect: ClassDecorator;\n@reflect\nclass Order {\n    static root = new Order();\n    name: string = "";\n}\nclass Line {\n    static empty = new Line();\n}\n`;
        const { code } = emitSource(fileName, text);
        assert.match(code, /let Order = class Order \{/);
        assert.match(code, /^class Line \{/m);
        assert.doesNotMatch(code, /: string/);
    });

    test("the helpers ahead of the first statement are mapped", () => {
        const text = `// header\ndeclare const reflect: ClassDecorator;\n@reflect\nclass Order {\n}\n`;
        const { code, map } = emitSource(fileName, text);
        const lines = code.split("\n");
        const helper = lines.findIndex(line => line.startsWith("var __decorate"));
        assert.notEqual(helper, -1);
        assert.equal(map.mappings.split(";")[helper], "AAAA");
        assert.deepEqual(map.sources, [fileName]);
        assert.doesNotMatch(code, /sourceMappingURL/);
    });
});
