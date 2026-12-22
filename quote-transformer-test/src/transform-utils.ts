import * as path from 'path';
import { transformSource as transformText } from 'quote-transformer/transformSource';

export interface TransformDiagnostic { code: number; message: string; text: string }

// Anchored to THIS PACKAGE, never to process.cwd(): the transformer names the package by walking up to the
// nearest package.json, and the expectations all assert packageName "quote-test".
// import.meta.dirname is src/ at runtime, so one level up is the package root.
const fileName = path.resolve(import.meta.dirname, '..', '__test__.ts');

export function transformSource(source: string): string {
    return transformText(fileName, source).code;
}

export function transformWithDiagnostics(source: string): { output: string; diagnostics: TransformDiagnostic[] } {
    const result = transformText(fileName, source);
    return {
        output: result.code,
        diagnostics: result.errors.map(error => ({ code: error.code, message: error.message, text: source.substr(error.start, error.length) })),
    };
}

export function normalize(s: string): string {
    return s.replace(/\s+/g, ' ').trim();
}
