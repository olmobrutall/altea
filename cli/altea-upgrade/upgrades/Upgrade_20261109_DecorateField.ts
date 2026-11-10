import { UpgradeBase } from "../UpgradeRunner.js";
import type { UpgradeContext } from "../UpgradeContext.js";

// Decorators applied from OUTSIDE a class now go through `decorateField` / `decorateType`, which check each
// decorator against the class; `overrideImplementedBy` is gone.
//
//   overrideImplementedBy(X, x => x.f, () => [A])   →  X.decorateField(x => x.f, implementedBy(() => [A]))
//   legacyColumnName("N")(X.prototype, "f")          →  X.decorateField(x => x.f, legacyColumnName("N"))
//   primaryKey("uuid")(X)                            →  X.decorateType(primaryKey("uuid"))
export default class Upgrade_20261109_DecorateField extends UpgradeBase {
    get description(): string { return "overrideImplementedBy and hand-applied decorators → decorateField / decorateType"; }

    execute(uctx: UpgradeContext): void {
        uctx.forEachCodeFile("*.ts,*.tsx", file => {
            const before = file.content;
            let content = rewriteOverrideImplementedBy(before);
            content = rewriteFieldDecorators(content);
            content = rewriteTypeDecorators(content);
            if (content === before)
                return;
            file.content = content;

            if (before.includes("overrideImplementedBy"))
                file.replacePartsInImport(p => p.endsWith("/data/decorators") || p === "./decorators", (_p, parts) => {
                    if (!parts.includes("overrideImplementedBy"))
                        return undefined;
                    const next = parts.filter(part => part !== "overrideImplementedBy");
                    if (!next.includes("implementedBy"))
                        next.push("implementedBy");
                    return next;
                });
        });
    }
}

/** `overrideImplementedBy(X, x => x.f, types)` in code (not in a comment), with its arguments split by bracket depth. */
function rewriteOverrideImplementedBy(content: string): string {
    const call = "overrideImplementedBy(";
    let pos = 0;
    for (;;) {
        const start = content.indexOf(call, pos);
        if (start < 0)
            return content;
        const before = start > 0 ? content[start - 1] : "";
        if (/[\w.$`]/.test(before) || isCommentOrString(content, start)) {
            pos = start + call.length;
            continue;
        }

        const parsed = splitArguments(content, start + call.length);
        // A generic argument (`overrideImplementedBy<any>(…)`) is not this shape: leave it for a person.
        if (parsed == null || parsed.args.length !== 3) {
            pos = start + call.length;
            continue;
        }
        const [type, selector, types] = parsed.args;
        const replacement = `${type.trim()}.decorateField(${selector.trim()}, implementedBy(${types.trimStart()}))`;
        content = content.slice(0, start) + replacement + content.slice(parsed.end + 1);
        pos = start + replacement.length;
    }
}

/**
 * `decorator(…)(X.prototype, "f")` → `X.decorateField(x => x.f, decorator(…))`. The decorator call is found by
 * walking BACK from `(X.prototype, "f")` over its bracketed arguments, so a lambda with calls inside it
 * (`validate<E>(async e => compare(a, b) < 0 ? …)`) is taken whole.
 */
function rewriteFieldDecorators(content: string): string {
    const target = /\((\w+)\.prototype, ["'](\w+)["']\)/g;
    let result = "", last = 0;
    for (const m of content.matchAll(target)) {
        const open = m.index;
        if (content[open - 1] !== ")")
            continue;
        const argsOpen = matchBackward(content, open - 1);
        if (argsOpen == null)
            continue;
        // The decorator's name, with an optional type argument: `legacyColumnName`, `validate<E>`.
        const head = /([A-Za-z_$][\w$]*(?:<[^<>()]*>)?)$/.exec(content.slice(0, argsOpen));
        if (head == null || isCommentOrString(content, argsOpen - head[1].length))
            continue;
        const start = argsOpen - head[1].length;
        const decorator = content.slice(start, open);
        const [, type, field] = m;
        const p = type[0].toLowerCase();
        result += content.slice(last, start) + `${type}.decorateField(${p} => ${p}.${field}, ${decorator})`;
        last = open + m[0].length;
    }
    return result + content.slice(last);
}

/** The index of the `(` / `[` / `{` matching the closing bracket at `close`, ignoring brackets in strings. */
function matchBackward(content: string, close: number): number | undefined {
    let depth = 0;
    for (let i = close; i >= 0; i--) {
        const c = content[i];
        if (c === '"' || c === "'" || c === "`") {
            const opening = content.lastIndexOf(c, i - 1);
            if (opening < 0)
                return undefined;
            i = opening;
            continue;
        }
        if (c === ")" || c === "]" || c === "}") depth++;
        else if (c === "(" || c === "[" || c === "{") {
            depth--;
            if (depth === 0)
                return i;
        }
    }
    return undefined;
}

const typeDecorators = ["primaryKey", "tableName", "legacyTableName", "rowVersionColumn", "systemVersioned",
    "legacyClassName", "legacyCleanName", "niceName", "nicePluralName", "gender", "descriptionOptions",
    "index", "uniqueIndex", "fullTextIndex", "vectorIndex"];

/** `primaryKey("uuid")(X);` (a known class decorator applied to a class by hand) → `X.decorateType(primaryKey("uuid"));`. */
function rewriteTypeDecorators(content: string): string {
    const names = typeDecorators.join("|");
    return content.replace(new RegExp(`(^|[\\s;{])((?:${names})\\((?:[^()]|\\([^()]*\\))*\\))\\(([A-Z]\\w*)\\);`, "gm"),
        (_m, lead: string, decorator: string, type: string) => `${lead}${type}.decorateType(${decorator});`);
}

function isCommentOrString(content: string, index: number): boolean {
    const lineStart = content.lastIndexOf("\n", index) + 1;
    const head = content.slice(lineStart, index);
    const trimmed = head.trimStart();
    return trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")
        || (head.split('"').length - 1) % 2 === 1 || (head.split("'").length - 1) % 2 === 1;
}

/** The arguments of the call whose `(` ends just before `start`, and the index of its `)`. */
function splitArguments(content: string, start: number): { args: string[]; end: number } | undefined {
    const args: string[] = [];
    let depth = 0, from = start, quote: string | undefined;
    for (let i = start; i < content.length; i++) {
        const c = content[i];
        if (quote != null) {
            if (c === "\\") i++;
            else if (c === quote) quote = undefined;
            continue;
        }
        if (c === '"' || c === "'" || c === "`") quote = c;
        else if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") {
            if (depth === 0) {
                args.push(content.slice(from, i));
                return { args, end: i };
            }
            depth--;
        }
        else if (c === "," && depth === 0) {
            args.push(content.slice(from, i));
            from = i + 1;
        }
    }
    return undefined;
}
