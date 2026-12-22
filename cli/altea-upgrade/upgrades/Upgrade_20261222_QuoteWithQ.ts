import { UpgradeBase } from "../UpgradeRunner.js";
import type { UpgradeContext } from "../UpgradeContext.js";

// A lambda is quoted because it is written inside `q(…)`, no longer because of the TYPE it is assigned to:
//
//     table(ProductEntity).filter(q(p => p.price > 100)).orderBy(q(p => p.name))
//     ctx.subCtx(q(a => a.name))            token(q(a => a.id))            { property: q(a => a.quantity) }
//
// `q` is a global and needs no import. `Quoted<T>` now REQUIRES its expression tree, so a lambda this step
// missed does not compile ("… is not assignable to … { __quoted … }"): wrap it in `q(…)`.
//
// DELIBERATELY ROUGH — text only, no parser. It wraps a lambda written in place as an argument of
//   - a method that only exists on altea types (`subCtx`, `token`, `executeUpdate`, `withUniqueIndex`…), anywhere;
//   - a query operator that arrays also have (`filter`, `map`, `some`…), only in a chain that starts at
//     `table(…)`, `view(…)` or a name that says query;
//   - the key `property:`.
// What it cannot see: a chain continued from a variable, a lambda with a block body (not quotable: the
// transformer says so), and query source kept as DATA — a stored eval / workflow / dynamic script.
//
// `EntityTable`'s `columns` is now a function of the table, `columns={c => [ … ]}`: the row type comes
// from `ctx`, another prop of the same element, and only a lambda with an untyped parameter is checked late
// enough to know it. This step adds the `c => ` in files that use `<EntityTable`.
//
// The build is plain `tsc -b` now and emits declarations only; nothing runs compiled JavaScript. This step
// renames `tspc` to `tsc` and `@altea/altea/register.mjs` to `register.source.mjs` in scripts and editor
// configuration. BY HAND, following the reference application:
//   - each vite config: `plugins: [...alteaSource(), …]` from `@altea/altea/vite.source.mjs`, with the
//     entry named by its source (`ssr: "app/webServer.server.ts"`), and `index.html` pointing at
//     `/app/main.client.ts`;
//   - node entry points named by their source: `node --import @altea/altea/register.source.mjs app/x.ts`;
//   - delete every `dist` once, so no stale JavaScript is left beside the declarations.
//
// Two things the build will also report:
//   - `'a' is of type 'unknown'` on a `q(a => …)`: the parameter type could not arrive, for the reason
//     above, in a component of your own. Give that prop the same shape, or name the type argument.
//   - a local variable or parameter called `q` around a `q(…)`: rename the local.

const ANYWHERE = ["subCtx", "token", "nicePropertyName", "niceName", "memberInfo", "inDB", "decorateField", "thenTyped",
    "withUniqueIndex", "withIndex", "addIndex", "withExpressionFrom", "withExpressionTo", "withStateMachine",
    "executeUpdate", "executeUpdatePart", "executeInsert", "innerJoin", "leftJoin", "rightJoin", "fullJoin",
    "uniqueIndex", "vectorIndex", "fullTextIndex", "registerCustomLite", "registerCompile", "registerWithParameter",
    "fieldRoute", "ignoreFieldRoute", "propertyRoute", "tryPropertyRoute", "addLambda", "expandLite", "expandEntity",
    "orderByDescending", "thenBy", "thenByDescending", "unionBy", "exceptBy", "intersectBy", "asQuoted", "memberPath",
    "updateSqlSync", "deleteSqlSync", "insertAfterLine"];

const TERMINALS = ["toArray", "count", "some", "every", "includes", "min", "max", "sum", "avg", "minBy", "maxBy",
    "first", "firstOrNull", "last", "lastOrNull", "single", "singleOrNull", "executeDelete", "executeDeleteChunks",
    "executeUpdate", "executeUpdatePart", "executeInsert"];

const IN_A_QUERY = new Set([...TERMINALS, "filter", "map", "flatMap", "orderBy", "orderByDescending", "thenBy",
    "thenByDescending", "top", "skip", "distinct", "distinctBy", "concat", "union", "intersect", "except", "unionBy",
    "intersectBy", "exceptBy", "withHint", "overrideSystemTime", "defaultIfEmpty", "disableQueryFilter", "reverse",
    "orderAlsoByKeys", "ofType", "cast", "expandLite", "expandEntity", "groupBy", "join", "innerJoin", "leftJoin",
    "rightJoin", "fullJoin"]);

const ANYWHERE_CALL = new RegExp(String.raw`(?<![\w$])(?:${ANYWHERE.join("|")})\(`, "g");
const PROPERTY_KEY = /(?<![\w$.])property\s*:\s*/g;
const ROOT = /\b(?:table|view|query|\w+Query)\b/g;
const NEXT_CALL = /^\s*!?\s*\??\.\s*([A-Za-z_]\w*)\(/;
const LAMBDA_HEAD = /^\s*(?:async\s+)?(?:[A-Za-z_$][\w$]*|\((?:[^()]|\([^()]*\))*\))\s*=>\s*(?!\{)/;

export default class Upgrade_20261222_QuoteWithQ extends UpgradeBase {
    get description(): string { return "Quoted lambdas are written q(a => …): table(X).filter(q(a => …)), ctx.subCtx(q(a => a.name))"; }

    execute(uctx: UpgradeContext): void {
        uctx.forEachCodeFile("*.ts,*.tsx", file => {
            file.content = wrapQuotedLambdas(file.content);

            if (file.contains(/<EntityTable\b/))
                file.replace(/\bcolumns=\{\[/g, "columns={c => [");
        });

        uctx.forEachCodeFile("*.json,*.mjs", file => {
            file.replace(/\btspc\b/g, "tsc");
            file.replace(/@altea\/altea\/register\.mjs/g, "@altea/altea/register.source.mjs");
        });
    }
}

export function wrapQuotedLambdas(text: string): string {
    const wraps = new Map<number, number>();

    const wrapArguments = (open: number): number => {
        const close = closing(text, open);
        if (close == -1)
            return -1;
        for (let start = open + 1; start < close;) {
            const end = argumentEnd(text, start, close);
            wrapLambda(start, end);
            start = end + 1;
        }
        return close + 1;
    };

    const wrapLambda = (start: number, end: number): void => {
        const source = text.slice(start, end);
        if (LAMBDA_HEAD.test(source))
            wraps.set(start + (source.length - source.trimStart().length), start + source.trimEnd().length);
    };

    for (const call of text.matchAll(ANYWHERE_CALL))
        wrapArguments(call.index + call[0].length - 1);

    for (const key of text.matchAll(PROPERTY_KEY)) {
        const start = key.index + key[0].length;
        wrapLambda(start, argumentEnd(text, start, text.length));
    }

    for (const root of text.matchAll(ROOT)) {
        let position = root.index + root[0].length;
        if (text[position] === "(")
            position = closing(text, position) + 1;

        while (position > 0) {
            const call = NEXT_CALL.exec(text.slice(position, position + 200));
            if (call == null || !IN_A_QUERY.has(call[1]))
                break;
            position = wrapArguments(position + call[0].length - 1);
        }
    }

    let result = text;
    for (const [start, end] of [...wraps].sort((a, b) => b[0] - a[0]))
        result = result.slice(0, start) + "q(" + result.slice(start, end) + ")" + result.slice(end);
    return result;
}

const OPENING: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/** The index of the bracket that closes the one at `open`. Strings are skipped; a regex literal is not. */
function closing(text: string, open: number): number {
    return scan(text, open + 1, text.length, false);
}

/** Where the argument starting at `start` ends: the next `,` or closing bracket at its own depth. */
function argumentEnd(text: string, start: number, limit: number): number {
    const end = scan(text, start, limit, true);
    return end == -1 ? limit : end;
}

function scan(text: string, from: number, limit: number, stopAtComma: boolean): number {
    const expected: string[] = [];
    for (let i = from; i < limit; i++) {
        const c = text[i];
        if (c == "\"" || c == "'" || c == "`") {
            for (i++; i < limit && text[i] != c; i++)
                if (text[i] == "\\")
                    i++;
        }
        else if (c in OPENING)
            expected.push(OPENING[c]);
        else if (c == ")" || c == "]" || c == "}") {
            if (expected.length == 0)
                return i;
            expected.pop();
        }
        else if (stopAtComma && c == "," && expected.length == 0)
            return i;
    }
    return -1;
}
