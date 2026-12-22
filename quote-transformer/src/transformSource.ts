import { API, JsxEmit, ModuleKind, ScriptKind, ScriptTarget } from "typescript/sync";
import { rewrite, type Edit } from "./rewrite.js";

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
}

// ---- The compiler -----------------------------------------------------------------------------------------

// TypeScript runs as a native process, one per process that transforms, started on first use. It ends with
// the process; closeCompiler() ends it earlier. A caller that already runs one hands it in instead.
let api: API | undefined;

function compiler(own: API | undefined): API {
  return own ?? (api ??= new API());
}

export function closeCompiler(): void {
  api?.close();
  api = undefined;
}

function scriptKindOf(fileName: string): ScriptKind {
  return /\.tsx$/i.test(fileName) ? ScriptKind.TSX :
    /\.jsx$/i.test(fileName) ? ScriptKind.JSX :
      /\.[cm]?js$/i.test(fileName) ? ScriptKind.JS : ScriptKind.TS;
}

// What a file must contain for the rewrite to have anything to do. Most files of an application's
// dependencies do not, and are not parsed at all.
const TRIGGER = /\bq\s*\(|@(?:reflect|entity|part|field|quoted)\b|\b(?:msg|init|withQuoted|registerEnum|registerObject|setDefaultCulture|setDefaultDatabaseSchema)\s*\(/;

/**
 * The quote rewrite as text to text: TypeScript in, TypeScript out, one file at a time and with no type
 * information. Only what is rewritten changes, and no line moves.
 */
export function transformSource(fileName: string, text: string, typescript?: API): TransformSourceResult {
  if (!TRIGGER.test(text))
    return { code: text, map: null, errors: [] };

  const lease = compiler(typescript).createSourceFile(fileName, text, { scriptKind: scriptKindOf(fileName) });
  try {
    const { edits, errors } = rewrite(lease.sourceFile, fileName);

    const lineStarts = lineStartsOf(text);
    const located = errors.map((error): TransformError => {
      const line = lineOf(lineStarts, error.start);
      return { ...error, line: line + 1, column: error.start - lineStarts[line] + 1 };
    });

    if (edits.length == 0)
      return { code: text, map: null, errors: located };

    return { code: applyEdits(text, edits), map: lineMap(fileName, text, edits), errors: located };
  } finally {
    lease.dispose();
  }
}

function applyEdits(text: string, edits: Edit[]): string {
  let code = "";
  let position = 0;
  for (const edit of edits) {
    if (edit.start < position)
      throw new Error(`quote-transformer: overlapping rewrites at offset ${edit.start}`);
    code += text.slice(position, edit.start) + edit.text;
    position = edit.end;
  }
  return code + text.slice(position);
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

// ---- Emit -------------------------------------------------------------------------------------------------

export interface EmitSourceResult {
  code: string;
  map: SourceMapV3;
}

const EMIT_OPTIONS = {
  target: ScriptTarget.ES2022,
  module: ModuleKind.ESNext,
  verbatimModuleSyntax: true,
  experimentalDecorators: true,
  jsx: JsxEmit.ReactJSX,
  sourceMap: true,
};

/**
 * The JavaScript of one file, as the compiler emits it. A bundler's own TypeScript transform is not a
 * substitute: it renames a class that refers to itself (`const _X = class _X`) and leaves a decorated one
 * anonymous, and class names are read at runtime.
 */
export function emitSource(fileName: string, text: string, typescript?: API): EmitSourceResult {
  const output = compiler(typescript).transpileModule(text, { fileName, compilerOptions: EMIT_OPTIONS });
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
