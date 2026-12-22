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
/**
 * The quote rewrite as text to text: TypeScript in, TypeScript out, one file at a time and with no type
 * information. It runs the same tree transformer the compiler plugin runs, then writes back only the nodes
 * that changed.
 */
export declare function transformSource(fileName: string, text: string, options?: TransformSourceOptions): TransformSourceResult;
export interface EmitSourceResult {
    code: string;
    map: SourceMapV3;
}
/**
* The JavaScript of one file, as the compiler emits it. A bundler's own TypeScript transform is not a
* substitute: it renames a class that refers to itself (`const _X = class _X`) and leaves a decorated one
* anonymous, and class names are read at runtime.
*/
export declare function emitSource(fileName: string, text: string): EmitSourceResult;
