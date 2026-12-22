import type * as ts from '@typescript/typescript6';
export interface QuoteTransformerHost {
    /** The compiler the nodes come from: there must be exactly one, or `ts.is*` meets nodes of another copy. */
    ts: typeof ts;
    /** Receives what cannot be quoted (TS9876). */
    addDiagnostic(diagnostic: ts.Diagnostic): void;
}
/** The rewrite as a TypeScript transformer. It reads syntax only: no program, no type checker. */
export default function transformerFactory({ ts, addDiagnostic }: QuoteTransformerHost): (ctx: ts.TransformationContext) => ts.Transformer<ts.SourceFile>;
