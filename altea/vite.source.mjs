// Vite over the SOURCES of the workspace.
//
// The quote rewrite needs no type information, so it runs here as a per-file text transform
// (quote-transformer/transformSource). Nothing has to be compiled first: `tsc -b` is only the type check.
//
// The JavaScript is then emitted by TypeScript, one file at a time (emitSource), and NOT by Vite's own
// TypeScript transform. That one renames a class that refers to itself (`const _X = class _X`) and leaves a
// decorated class anonymous, and Vite forces `keepNames` off for it. altea reads class names at runtime
// (registration.ts walks a prototype chain looking for "BaseEntity"), so a type stops resolving.
//
// Every workspace package exports `./dist/**.js`, and those files are not built. A specifier is answered
// with the source that stands behind the file its package exports name. A module is therefore always
// reached under its source path, whichever way it was imported, and has one identity.
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { emitSource, transformSource } from "quote-transformer/transformSource";
import { isSource, sourcePaths } from "./sourcePaths.mjs";

const SOURCE_FILE = /^(?!.*\/node_modules\/).*\.tsx?$/;

/**
 * @param {{ outDir?: string, pinImportMetaUrl?: boolean | ((file: string) => boolean) }} [options]
 *   outDir            the folder a package's exports name, in every package. Default "dist".
 *   pinImportMetaUrl  a bundle is one file, so `import.meta.url` would be the bundle's. This replaces it in
 *                     each module with the URL of the .js that module is emitted to, which is where a
 *                     package looks for the resources beside it. The bundle then carries absolute paths.
 *                     A function chooses per file.
 * @returns {import("vite").Plugin[]}  resolve, quote, emit: in that order.
 */
export function alteaSource(options = {}) {
    const { sourceTwin, emittedTwin, packageSource } = sourcePaths(options.outDir);
    const pins = typeof options.pinImportMetaUrl == "function" ? options.pinImportMetaUrl : () => options.pinImportMetaUrl === true;

    return [
        {
            name: "altea:source-of-dist",
            enforce: "pre",

            async resolveId(source, importer, resolveOptions) {
                const root = this.environment?.config?.root;
                const from = importer != null ? path.dirname(splitQuery(importer)[0]) : root;
                const [specifier, specifierQuery] = splitQuery(source);
                const exported = from == null || path.isAbsolute(specifier) ? null : packageSource(specifier, from.replaceAll("\\", "/"));
                if (exported != null)
                    return exported + specifierQuery;

                const resolved = await this.resolve(source, importer, { ...resolveOptions, skipSelf: true });
                if (resolved != null && resolved.external)
                    return resolved;

                const id = resolved?.id ?? unresolvedPath(source, importer, root);
                if (id == null)
                    return resolved;

                const [file, query] = splitQuery(id);
                const twin = sourceTwin(file);
                if (twin == null)
                    return resolved;
                return resolved == null ? twin + query : { ...resolved, id: twin + query };
            },
        },
        {
            name: "altea:quote",
            enforce: "pre",

            transform(code, id) {
                const [file] = splitQuery(id);
                if (!isSource(file))
                    return null;

                const emitted = code.includes("import.meta.url") && pins(file) ? emittedTwin(file) : null;
                const pinned = emitted != null;
                if (pinned)
                    code = code.replaceAll("import.meta.url", JSON.stringify(pathToFileURL(emitted).href));

                const result = transformSource(file, code);
                if (result.errors.length > 0) {
                    const first = result.errors[0];
                    this.error({ message: first.message, id: file, loc: { file, line: first.line, column: first.column - 1 } });
                }
                if (result.map != null)
                    return { code: result.code, map: result.map };
                return pinned ? { code, map: null } : null;
            },
        },
        {
            name: "altea:emit",
            enforce: "pre",

            // A web worker is bundled apart, with the plugins named for it and no others.
            config() {
                return { esbuild: { exclude: [SOURCE_FILE] }, worker: { plugins: () => alteaSource(options) } };
            },

            transform(code, id) {
                const [file] = splitQuery(id);
                return isSource(file) ? emitSource(file, code) : null;
            },
        },
    ];
}

function splitQuery(id) {
    const at = id.indexOf("?");
    return at < 0 ? [id, ""] : [id.slice(0, at), id.slice(at)];
}

/** Where a relative or root-relative specifier, or an entry, points when nothing is there for Vite to resolve. */
function unresolvedPath(source, importer, root) {
    if (source.startsWith("file:"))
        return fileURLToPath(source);
    if (importer == null && root != null && !path.isAbsolute(source) && !source.startsWith("/"))
        return path.resolve(root, source);
    if (source.startsWith("./") || source.startsWith("../"))
        return importer == null ? null : path.resolve(path.dirname(splitQuery(importer)[0]), source);
    if (source.startsWith("/") && root != null)
        return path.join(root, source);
    return path.isAbsolute(source) ? source : null;
}
