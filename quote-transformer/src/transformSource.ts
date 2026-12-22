import * as ts from 'typescript';
import transformerFactory from './transformerFactory';

export interface TransformError {
  code: number;
  message: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  start: number;
  length: number;
}

export interface TransformSourceOptions {
  /** Re-parse the result and compare it with the transformed tree; a mismatch falls back to printing the whole file. */
  verify?: boolean;
}

export interface SourceMapV3 {
  version: 3;
  file: string;
  sources: string[];
  names: string[];
  mappings: string;
}

export interface TransformSourceResult {
  /** TypeScript, with every rewrite applied. Text outside the rewritten ranges is byte-identical to the input. */
  code: string;
  /** null when nothing changed. */
  map: SourceMapV3 | null;
  errors: TransformError[];
  /** True when the edits could not be applied as text and the whole file was printed instead. */
  reprinted: boolean;
}

interface Edit { start: number; end: number; text: string }

const noProgram = {
  getTypeChecker(): never {
    throw new Error("quote-transformer: transformSource has no type checker, so strict mode and the type trigger are not available");
  },
} as unknown as ts.Program;

function scriptKindOf(fileName: string): ts.ScriptKind {
  return /\.tsx$/i.test(fileName) ? ts.ScriptKind.TSX :
    /\.jsx$/i.test(fileName) ? ts.ScriptKind.JSX :
      /\.[cm]?js$/i.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

/**
 * The quote rewrite as text to text: TypeScript in, TypeScript out, one file at a time and with no type
 * information. It runs the same tree transformer the compiler plugin runs, then writes back only the nodes
 * that changed.
 */
export function transformSource(fileName: string, text: string, options?: TransformSourceOptions): TransformSourceResult {
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.ESNext, /*setParentNodes*/ true, scriptKindOf(fileName));

  const errors: TransformError[] = [];
  const addDiagnostic = (d: ts.Diagnostic): number => {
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

  const transformer = transformerFactory(noProgram, undefined, { ts, addDiagnostic } as never);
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

    return { code, map: lineMap(fileName, text, edits!), errors, reprinted: false };
  } finally {
    result.dispose();
  }
}

// ---- Tree to edits ----------------------------------------------------------------------------------------

type Slot = ts.Node | ts.NodeArray<ts.Node>;

function slotsOf(node: ts.Node): Slot[] {
  const slots: Slot[] = [];
  ts.forEachChild(node, child => { slots.push(child); }, children => { slots.push(children); });
  return slots;
}

function isNodeArray(slot: Slot): slot is ts.NodeArray<ts.Node> {
  return Array.isArray(slot);
}

// A node whose difference from its original can sit in a property that is not a child (`isTypeOnly`), so
// comparing children would call it unchanged.
function isAlwaysReplaced(node: ts.Node): boolean {
  return ts.isImportDeclaration(node) || ts.isImportClause(node) || ts.isImportSpecifier(node)
    || ts.isExportDeclaration(node) || ts.isExportSpecifier(node) || ts.isNamedImports(node);
}

function holdsStatements(node: ts.Node): boolean {
  return ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node);
}

function collectEdits(sourceFile: ts.SourceFile, transformed: ts.SourceFile): Edit[] | null {
  const originals = new Set<ts.Node>();
  (function mark(node: ts.Node): void {
    originals.add(node);
    ts.forEachChild(node, mark);
  })(sourceFile);

  const text = sourceFile.text;
  const edits: Edit[] = [];
  const raw = (node: ts.Node): string => text.slice(node.getStart(sourceFile), node.end);

  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }, {
    substituteNode: (_hint, node) => {
      if (!originals.has(node) || ts.isSourceFile(node))
        return node;
      placeholders.push(raw(node));
      return ts.factory.createIdentifier(`__quote_raw_${placeholders.length - 1}__`);
    },
  });
  let placeholders: string[] = [];

  // A new node as text: untouched descendants are copied from the source, the rest is printed on one line
  // so that the edit adds no lines of its own.
  function print(node: ts.Node): string {
    if (originals.has(node))
      return raw(node);
    placeholders = [];
    let printed = printer.printNode(ts.EmitHint.Unspecified, node, sourceFile);
    if (!printed.includes("`"))
      printed = printed.replace(/\s*\n\s*/g, " ");
    const slices = placeholders;
    return printed.replace(/__quote_raw_(\d+)__/g, (_, index: string) => slices[Number(index)]);
  }

  function replace(original: ts.Node, now: ts.Node): void {
    edits.push({ start: original.getStart(sourceFile), end: original.end, text: print(now) });
  }

  function originalOf(node: ts.Node): ts.Node | undefined {
    if (originals.has(node))
      return node;
    const original = ts.getOriginalNode(node);
    return original !== node && originals.has(original) ? original : undefined;
  }

  // False when the list cannot be edited in place; the caller then replaces the node that owns it.
  function diffStatements(owner: ts.Node, before: ts.NodeArray<ts.Node>, after: ts.NodeArray<ts.Node>): boolean {
    const mark = edits.length;
    let next = 0;
    let pending: ts.Node[] = [];

    const flush = (position: number, atEnd: boolean): void => {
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
      flush(original!.getStart(sourceFile), false);
      diff(original!, statement);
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

  function diffChildren(original: ts.Node, now: ts.Node): boolean {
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
        diff(b, a as ts.Node);
      else if (!statements)
        b.forEach((node, index) => diff(node, (a as ts.NodeArray<ts.Node>)[index]));
      else if (!diffStatements(original, b, a as ts.NodeArray<ts.Node>)) {
        edits.length = mark;
        return false;
      }
    }
    return true;
  }

  function diff(original: ts.Node, now: ts.Node): void {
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

function applyEdits(text: string, edits: Edit[]): string {
  let code = "";
  let position = 0;
  for (const edit of edits) {
    code += text.slice(position, edit.start) + edit.text;
    position = edit.end;
  }
  return code + text.slice(position);
}

// ---- Verification -----------------------------------------------------------------------------------------

function tokensOf(file: ts.SourceFile): string {
  return ts.createPrinter({ removeComments: true }).printFile(file).replace(/[\s;,()]/g, "");
}

function sameTokens(code: string, fileName: string, transformed: ts.SourceFile, sourceFile: ts.SourceFile): boolean {
  const reparsed = ts.createSourceFile(fileName, code, ts.ScriptTarget.ESNext, false, scriptKindOf(fileName));
  const expected = ts.createSourceFile(fileName, ts.createPrinter().printFile(transformed), ts.ScriptTarget.ESNext, false, scriptKindOf(sourceFile.fileName));
  return tokensOf(reparsed) === tokensOf(expected);
}

// ---- Source map -------------------------------------------------------------------------------------------

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function vlq(value: number): string {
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

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++)
    if (text.charCodeAt(i) == 10)
      starts.push(i + 1);
  return starts;
}

function lineOf(starts: number[], position: number): number {
  let low = 0, high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle] <= position) low = middle; else high = middle - 1;
  }
  return low;
}

// One segment where each copied stretch and each edit begins, and one at the start of every line they
// span. An edit maps as a whole to the place it replaced.
function lineMap(fileName: string, text: string, edits: Edit[]): SourceMapV3 {
  const sourceStarts = lineStartsOf(text);
  const lines: [column: number, sourceLine: number, sourceColumn: number][][] = [[]];
  let column = 0;

  const emit = (chunk: string, sourceStart: number, advances: boolean): void => {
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
      } else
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

export interface EmitSourceResult {
  code: string;
  map: SourceMapV3;
}

const EMIT_OPTIONS: ts.CompilerOptions = {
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
export function emitSource(fileName: string, text: string): EmitSourceResult {
  const output = ts.transpileModule(text, { fileName, compilerOptions: EMIT_OPTIONS });
  const map = JSON.parse(output.sourceMapText!) as SourceMapV3;
  map.sources = [fileName];
  delete (map as { sourceRoot?: string }).sourceRoot;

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
