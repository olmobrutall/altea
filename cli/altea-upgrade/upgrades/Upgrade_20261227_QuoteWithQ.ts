import { UpgradeBase } from "../UpgradeRunner.ts";
import type { UpgradeContext } from "../UpgradeContext.ts";

// A lambda is quoted because it is written inside `q(…)`, no longer because of the TYPE it is assigned to:
//
//     table(ProductEntity).filter(q(p => p.price > 100)).orderBy(q(p => p.name))
//     ctx.subCtx(q(a => a.name))            token(q(a => a.id))            { property: q(a => a.quantity) }
//
// `q` is a global and needs no import. `Quoted<T>` now REQUIRES its expression tree, so a lambda this step
// missed does not compile ("… is not assignable to … { __quoted … }"): wrap it in `q(…)`.
//
// DELIBERATELY ROUGH — text only, no parser. It wraps a lambda written in place as an argument of
//   - a method that only exists on altea types (`subCtx`, `token`, `executeUpdate`, `withUniqueIndex`…), anywhere,
//     also with type arguments (`@uniqueIndex<X>(a => …)`), and only the arguments that are quoted
//     (`insertAfterLine(a => a.name, ctx => […])`: the first);
//   - `expressions.register(…)`, `TypeConditionLogic.register(…)` and `new StateValidator(…)`;
//   - a query operator that arrays also have (`filter`, `map`, `some`…), only in a chain that starts at
//     `table(…)`, `view(…)` or a name that says query;
//   - a query operator in a chain that ends in something only a query has (`….map(a => a.id).toArray()`),
//     or, inside a lambda already wrapped, in a chain that starts at a method (`o => o.details().some(d => …)`);
//   - the keys `property:` and `canExecuteExpression:`.
// A `q` too many is harmless — a quoted function is still the function — so the rules lean that way.
// What it cannot see: a chain continued from a variable and not ended in the same statement, a lambda with
// a block body (not quotable: the
// transformer says so), and query source kept as DATA — a stored eval / workflow / dynamic script.
//
// `withQuoted` is gone: `q` also takes a function with one `return` (a member written in terms of `this`)
// and, with two arguments, the function that runs and the expression that is quoted. This step renames the
// calls and drops the import.
//
// `EntityTable`'s `columns` is now a function of the table, `columns={c => [ … ]}`: the row type comes
// from `ctx`, another prop of the same element, and only a lambda with an untyped parameter is checked late
// enough to know it. This step adds the `c => ` in files that use `<EntityTable`.
//
// The configuration that goes with it is the next three steps: Upgrade_20261223_RunFromSources,
// Upgrade_20261224_TypeScript7 and Upgrade_20261225_FullStackLaunch. Until they have run the application
// does not build: `q` is only replaced where the sources are loaded, not by the old compiler plugin.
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
    "updateSqlSync", "deleteSqlSync", "insertAfterLine", "insertBeforeLine", "removeLine", "replaceLine", "replaceAttributes",
    "append", "tokenSequence", "tryAddLambda", "tryMemberInfo", "accessedFields", "accessedRoutes", "tryRoute", "countByState",
    "columnNiceName", "columnRoute", "columnFieldInfo", "codeTab", "addExpressionSettings", "isExpressionVisible",
    "withExpressionWithParameter", "addUniqueIndex", "getIndexWhere", "stdDev", "stdDevP",
    // the test proxies of altea-playwright
    "lineLocator", "waitVisible", "waitPresent", "waitNotVisible", "waitNotPresent", "subContainer", "autoLine", "enumLine",
    "textBox", "textArea", "htmlEditor", "multiFile", "entityLine", "entityCombo", "entityDetail", "entityStrip",
    "entityRepeater", "entityTabRepeater", "entityTable", "entityCheckboxList"];

// Of these calls only the argument at this position is quoted; the others are functions that just run.
const QUOTED_ARGUMENT: Record<string, number> = {
    insertAfterLine: 0, insertBeforeLine: 0, removeLine: 0, replaceLine: 0, replaceAttributes: 0,
    registerWithParameter: 2, registerCompile: 2,
};

// `register` and a constructor say nothing on their own, so they are matched with what they are called on.
const QUALIFIED_CALLS: [RegExp, number][] = [
    [/\bexpressions\s*\.\s*register\(/g, 1],
    [/\bTypeConditionLogic\s*\.\s*register\(/g, 2],
    [/\bnew\s+StateValidator\s*(?:<[^<>()]*>)?\(/g, 1],
];

const TERMINALS = ["toArray", "count", "some", "every", "includes", "min", "max", "sum", "avg", "minBy", "maxBy",
    "first", "firstOrNull", "last", "lastOrNull", "single", "singleOrNull", "executeDelete", "executeDeleteChunks",
    "executeUpdate", "executeUpdatePart", "executeInsert"];

const IN_A_QUERY = new Set([...TERMINALS, "filter", "map", "flatMap", "orderBy", "orderByDescending", "thenBy",
    "thenByDescending", "top", "skip", "distinct", "distinctBy", "concat", "union", "intersect", "except", "unionBy",
    "intersectBy", "exceptBy", "withHint", "overrideSystemTime", "defaultIfEmpty", "disableQueryFilter", "reverse",
    "orderAlsoByKeys", "ofType", "cast", "expandLite", "expandEntity", "groupBy", "join", "innerJoin", "leftJoin",
    "rightJoin", "fullJoin"]);

const TYPE_ARGUMENTS = String.raw`(?:<(?:[^<>()]|<[^<>()]*>)*>)?`;
const ANYWHERE_CALL = new RegExp(String.raw`(?<![\w$])(${ANYWHERE.join("|")})${TYPE_ARGUMENTS}\(`, "g");
const PROPERTY_KEY = /(?<![\w$.])(?:property|canExecuteExpression)\s*:\s*/g;
const ROOT = /\b(?:table|view|query|\w+Query)\b/g;
const QUERY_ONLY = new Set(["toArray", "executeDelete", "executeDeleteChunks", "executeUpdate", "executeUpdatePart", "executeInsert"]);
const OPERATOR_CALL = new RegExp(String.raw`\.\s*(?:${[...IN_A_QUERY].join("|")})\(`, "g");
const METHOD_RESULT = /(?<![\w$.])[A-Za-z_$][\w$]*\s*\.\s*[A-Za-z_$][\w$]*\(\)/g;
const NEXT_CALL = /^\s*!?\s*\??\.\s*([A-Za-z_]\w*)\(/;
const LAMBDA_HEAD = /^\s*(?:async\s+)?(?:[A-Za-z_$][\w$]*|\((?:[^()]|\([^()]*\))*\))\s*=>\s*(?!\{)/;

export default class Upgrade_20261222_QuoteWithQ extends UpgradeBase {
    get description(): string { return "Quoted lambdas are written q(a => …): table(X).filter(q(a => …)), ctx.subCtx(q(a => a.name))"; }

    execute(uctx: UpgradeContext): void {
        uctx.forEachCodeFile("*.ts,*.tsx", file => {
            file.content = wrapQuotedLambdas(file.content);

            if (file.contains(/<EntityTable\b/))
                file.replace(/\bcolumns=\{\[/g, "columns={c => [");

            if (file.contains(/\bwithQuoted\b/)) {
                file.replace(/^import\s*\{\s*withQuoted\s*\}\s*from\s*["'][^"']+["'];?[ \t]*\r?\n/gm, "");
                file.replace(/(?<=^import\s*\{[^}]*)\bwithQuoted\b\s*,\s*/gm, "");
                file.replace(/(?<=^import\s*\{[^}]*),\s*\bwithQuoted\b/gm, "");
                file.replace(/\bwithQuoted\(/g, "q(");
            }
        });
    }
}

export function wrapQuotedLambdas(text: string): string {
    const wraps = new Map<number, number>();

    const wrapArguments = (open: number, only?: number): number => {
        const close = closing(text, open);
        if (close == -1)
            return -1;
        for (let start = open + 1, index = 0; start < close; index++) {
            const end = argumentEnd(text, start, close);
            if (only == undefined || only == index)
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
        wrapArguments(call.index + call[0].length - 1, QUOTED_ARGUMENT[call[1]]);

    for (const [pattern, only] of QUALIFIED_CALLS)
        for (const call of text.matchAll(pattern))
            wrapArguments(call.index + call[0].length - 1, only);

    for (const key of text.matchAll(PROPERTY_KEY)) {
        const start = key.index + key[0].length;
        wrapLambda(start, argumentEnd(text, start, text.length));
    }

    /** The opening brackets of the query operators chained from `position`, and whether one is query-only. */
    const chain = (position: number): { opens: number[], queryOnly: boolean } => {
        const opens: number[] = [];
        let queryOnly = false;
        while (position > 0) {
            const call = NEXT_CALL.exec(text.slice(position, position + 200));
            if (call == null || !IN_A_QUERY.has(call[1]))
                break;
            queryOnly ||= QUERY_ONLY.has(call[1]);
            opens.push(position + call[0].length - 1);
            position = closing(text, opens.at(-1)!) + 1;
        }
        return { opens, queryOnly };
    };

    for (const root of text.matchAll(ROOT)) {
        const position = root.index + root[0].length;
        chain(text[position] === "(" ? closing(text, position) + 1 : position).opens.forEach(open => wrapArguments(open));
    }

    for (const operator of text.matchAll(OPERATOR_CALL)) {
        const found = chain(operator.index);
        if (found.queryOnly)
            found.opens.forEach(open => wrapArguments(open));
    }

    const wrapped = [...wraps];
    for (const method of text.matchAll(METHOD_RESULT))
        if (wrapped.some(([start, end]) => start < method.index && method.index < end))
            chain(method.index + method[0].length).opens.forEach(open => wrapArguments(open));

    // One wrap can be inside another, so each is two insertions at positions of the ORIGINAL text.
    const insertions = [...wraps].flatMap(([start, end]) => [{ at: start, text: "q(" }, { at: end, text: ")" }])
        .sort((a, b) => b.at - a.at);

    let result = text;
    for (const insertion of insertions)
        result = result.slice(0, insertion.at) + insertion.text + result.slice(insertion.at);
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
