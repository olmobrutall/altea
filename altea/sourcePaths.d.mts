/** See the comments in sourcePaths.mjs — this only gives the functions a type. */
export declare const SOURCE_EXTENSIONS: readonly string[];

export declare function isSource(file: string): boolean;

export declare function sourcePaths(outDir?: string): {
    /** The source a package specifier stands for, read from the package's `exports`; null when there is none. */
    packageSource(specifier: string, directory: string): string | null;
    /** The .js a source is emitted to. */
    emittedTwin(file: string): string | null;
    /** The .ts / .tsx an emitted .js was compiled from, if it is still there. */
    sourceTwin(file: string): string | null;
};
