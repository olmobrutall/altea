import type { SourceFile } from "typescript/ast";
export interface Edit {
    start: number;
    end: number;
    text: string;
}
export interface RewriteError {
    code: number;
    message: string;
    start: number;
    length: number;
}
export interface RewriteResult {
    edits: Edit[];
    errors: RewriteError[];
}
export declare function rewrite(sourceFile: SourceFile, fileName: string): RewriteResult;
