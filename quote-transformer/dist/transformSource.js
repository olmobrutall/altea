"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.transformSource = transformSource;
exports.emitSource = emitSource;
const ts = __importStar(require("typescript"));
const transformerFactory_1 = __importDefault(require("./transformerFactory"));
const noProgram = {
    getTypeChecker() {
        throw new Error("quote-transformer: transformSource has no type checker, so strict mode and the type trigger are not available");
    },
};
function scriptKindOf(fileName) {
    return /\.tsx$/i.test(fileName) ? ts.ScriptKind.TSX :
        /\.jsx$/i.test(fileName) ? ts.ScriptKind.JSX :
            /\.[cm]?js$/i.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}
/**
 * The quote rewrite as text to text: TypeScript in, TypeScript out, one file at a time and with no type
 * information. It runs the same tree transformer the compiler plugin runs, then writes back only the nodes
 * that changed.
 */
function transformSource(fileName, text, options) {
    const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.ESNext, /*setParentNodes*/ true, scriptKindOf(fileName));
    const errors = [];
    const addDiagnostic = (d) => {
        const start = d.start ?? 0;
        const position = sourceFile.getLineAndCharacterOfPosition(start);
        errors.push({
            code: d.code,
            message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
            line: position.line + 1,
            column: position.character + 1,
            start,
            length: d.length ?? 0,
        });
        return errors.length;
    };
    const transformer = (0, transformerFactory_1.default)(noProgram, undefined, { ts, addDiagnostic });
    const result = ts.transform(sourceFile, [transformer]);
    const transformed = result.transformed[0];
    try {
        if (transformed === sourceFile)
            return { code: text, map: null, errors, reprinted: false };
        const edits = collectEdits(sourceFile, transformed);
        let code = edits == null ? null : applyEdits(text, edits);
        if (code != null && options?.verify === true && !sameTokens(code, fileName, transformed, sourceFile))
            code = null;
        if (code == null)
            return { code: ts.createPrinter().printFile(transformed), map: null, errors, reprinted: true };
        return { code, map: lineMap(fileName, text, edits), errors, reprinted: false };
    }
    finally {
        result.dispose();
    }
}
function slotsOf(node) {
    const slots = [];
    ts.forEachChild(node, child => { slots.push(child); }, children => { slots.push(children); });
    return slots;
}
function isNodeArray(slot) {
    return Array.isArray(slot);
}
// A node whose difference from its original can sit in a property that is not a child (`isTypeOnly`), so
// comparing children would call it unchanged.
function isAlwaysReplaced(node) {
    return ts.isImportDeclaration(node) || ts.isImportClause(node) || ts.isImportSpecifier(node)
        || ts.isExportDeclaration(node) || ts.isExportSpecifier(node) || ts.isNamedImports(node);
}
function holdsStatements(node) {
    return ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node);
}
function collectEdits(sourceFile, transformed) {
    const originals = new Set();
    (function mark(node) {
        originals.add(node);
        ts.forEachChild(node, mark);
    })(sourceFile);
    const text = sourceFile.text;
    const edits = [];
    const raw = (node) => text.slice(node.getStart(sourceFile), node.end);
    const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }, {
        substituteNode: (_hint, node) => {
            if (!originals.has(node) || ts.isSourceFile(node))
                return node;
            placeholders.push(raw(node));
            return ts.factory.createIdentifier(`__quote_raw_${placeholders.length - 1}__`);
        },
    });
    let placeholders = [];
    // A new node as text: untouched descendants are copied from the source, the rest is printed on one line
    // so that the edit adds no lines of its own.
    function print(node) {
        if (originals.has(node))
            return raw(node);
        placeholders = [];
        let printed = printer.printNode(ts.EmitHint.Unspecified, node, sourceFile);
        if (!printed.includes("`"))
            printed = printed.replace(/\s*\n\s*/g, " ");
        const slices = placeholders;
        return printed.replace(/__quote_raw_(\d+)__/g, (_, index) => slices[Number(index)]);
    }
    function replace(original, now) {
        edits.push({ start: original.getStart(sourceFile), end: original.end, text: print(now) });
    }
    function originalOf(node) {
        if (originals.has(node))
            return node;
        const original = ts.getOriginalNode(node);
        return original !== node && originals.has(original) ? original : undefined;
    }
    // False when the list cannot be edited in place; the caller then replaces the node that owns it.
    function diffStatements(owner, before, after) {
        const mark = edits.length;
        let next = 0;
        let pending = [];
        const flush = (position, atEnd) => {
            if (pending.length == 0)
                return;
            const printed = pending.map(print).join(" ");
            edits.push({ start: position, end: position, text: atEnd ? "\n" + printed : printed + " " });
            pending = [];
        };
        for (const statement of after) {
            const original = originalOf(statement);
            const index = original == null ? -1 : before.indexOf(original, next);
            if (index == -1) {
                pending.push(statement);
                continue;
            }
            if (index != next) {
                edits.length = mark;
                return false;
            }
            flush(original.getStart(sourceFile), false);
            diff(original, statement);
            next = index + 1;
        }
        if (next != before.length) {
            edits.length = mark;
            return false;
        }
        if (pending.length > 0) {
            if (before.length == 0 && !ts.isSourceFile(owner)) {
                edits.length = mark;
                return false;
            }
            flush(before.length == 0 ? text.length : before[before.length - 1].end, true);
        }
        return true;
    }
    function diffChildren(original, now) {
        const before = slotsOf(original);
        const after = slotsOf(now);
        if (before.length != after.length)
            return false;
        const statements = holdsStatements(original);
        for (let i = 0; i < before.length; i++) {
            const b = before[i], a = after[i];
            if (isNodeArray(b) != isNodeArray(a))
                return false;
            if (!statements && isNodeArray(b) && isNodeArray(a) && b.length != a.length)
                return false;
        }
        const mark = edits.length;
        for (let i = 0; i < before.length; i++) {
            const b = before[i], a = after[i];
            if (!isNodeArray(b))
                diff(b, a);
            else if (!statements)
                b.forEach((node, index) => diff(node, a[index]));
            else if (!diffStatements(original, b, a)) {
                edits.length = mark;
                return false;
            }
        }
        return true;
    }
    function diff(original, now) {
        if (now === original)
            return;
        if (now.kind == original.kind && !isAlwaysReplaced(original) && ts.getOriginalNode(now) === original && diffChildren(original, now))
            return;
        replace(original, now);
    }
    if (!diffChildren(sourceFile, transformed))
        return null;
    edits.sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < edits.length; i++)
        if (edits[i].start < edits[i - 1].end)
            return null;
    return edits;
}
function applyEdits(text, edits) {
    let code = "";
    let position = 0;
    for (const edit of edits) {
        code += text.slice(position, edit.start) + edit.text;
        position = edit.end;
    }
    return code + text.slice(position);
}
// ---- Verification -----------------------------------------------------------------------------------------
function tokensOf(file) {
    return ts.createPrinter({ removeComments: true }).printFile(file).replace(/[\s;,()]/g, "");
}
function sameTokens(code, fileName, transformed, sourceFile) {
    const reparsed = ts.createSourceFile(fileName, code, ts.ScriptTarget.ESNext, false, scriptKindOf(fileName));
    const expected = ts.createSourceFile(fileName, ts.createPrinter().printFile(transformed), ts.ScriptTarget.ESNext, false, scriptKindOf(sourceFile.fileName));
    return tokensOf(reparsed) === tokensOf(expected);
}
// ---- Source map -------------------------------------------------------------------------------------------
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function vlq(value) {
    let rest = value < 0 ? (-value << 1) | 1 : value << 1;
    let encoded = "";
    do {
        let digit = rest & 31;
        rest >>>= 5;
        if (rest > 0)
            digit |= 32;
        encoded += BASE64[digit];
    } while (rest > 0);
    return encoded;
}
function lineStartsOf(text) {
    const starts = [0];
    for (let i = 0; i < text.length; i++)
        if (text.charCodeAt(i) == 10)
            starts.push(i + 1);
    return starts;
}
function lineOf(starts, position) {
    let low = 0, high = starts.length - 1;
    while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (starts[middle] <= position)
            low = middle;
        else
            high = middle - 1;
    }
    return low;
}
// One segment where each copied stretch and each edit begins, and one at the start of every line they
// span. An edit maps as a whole to the place it replaced.
function lineMap(fileName, text, edits) {
    const sourceStarts = lineStartsOf(text);
    const lines = [[]];
    let column = 0;
    const emit = (chunk, sourceStart, advances) => {
        let sourcePosition = sourceStart;
        let needsSegment = true;
        for (let i = 0; i < chunk.length; i++) {
            if (needsSegment) {
                const sourceLine = lineOf(sourceStarts, sourcePosition);
                lines[lines.length - 1].push([column, sourceLine, sourcePosition - sourceStarts[sourceLine]]);
                needsSegment = false;
            }
            if (advances)
                sourcePosition++;
            if (chunk.charCodeAt(i) == 10) {
                lines.push([]);
                column = 0;
                needsSegment = true;
            }
            else
                column++;
        }
    };
    let position = 0;
    for (const edit of edits) {
        emit(text.slice(position, edit.start), position, true);
        emit(edit.text, edit.start, false);
        position = edit.end;
    }
    emit(text.slice(position), position, true);
    let previousLine = 0, previousColumn = 0;
    const mappings = lines.map(segments => {
        let previousGenerated = 0;
        return segments.map(([generated, sourceLine, sourceColumn]) => {
            const encoded = vlq(generated - previousGenerated) + vlq(0) + vlq(sourceLine - previousLine) + vlq(sourceColumn - previousColumn);
            previousGenerated = generated;
            previousLine = sourceLine;
            previousColumn = sourceColumn;
            return encoded;
        }).join(",");
    }).join(";");
    return { version: 3, file: fileName, sources: [fileName], names: [], mappings };
}
const EMIT_OPTIONS = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    verbatimModuleSyntax: true,
    experimentalDecorators: true,
    jsx: ts.JsxEmit.ReactJSX,
    sourceMap: true,
};
/**
* The JavaScript of one file, as the compiler emits it. A bundler's own TypeScript transform is not a
* substitute: it renames a class that refers to itself (`const _X = class _X`) and leaves a decorated one
* anonymous, and class names are read at runtime.
*/
function emitSource(fileName, text) {
    const output = ts.transpileModule(text, { fileName, compilerOptions: EMIT_OPTIONS });
    const map = JSON.parse(output.sourceMapText);
    map.sources = [fileName];
    delete map.sourceRoot;
    const code = output.outputText.replace(/\r?\n\/\/# sourceMappingURL=.*\s*$/, "\n");
    // The helpers the compiler emits ahead of the first statement have no mapping, and a bundler that warns
    // about one of them then fails to say where. "AAAA" maps a line to wherever the previous mapping ended.
    const mappings = map.mappings.split(";");
    const emitted = code.split("\n");
    let line = emitted.findIndex((text, i) => mappings[i] == "" && text.startsWith("var __"));
    for (; line != -1 && line < mappings.length && mappings[line] == ""; line++)
        mappings[line] = "AAAA";
    map.mappings = mappings.join(";");
    return { code, map };
}
//# sourceMappingURL=transformSource.js.map