// Which source an emitted file was compiled from, and back. Shared by the hosts that run the sources of the
// workspace although every package exports `./dist/**.js`: vite.source.mjs and loader.source.mjs.
import { existsSync } from "node:fs";
import * as path from "node:path";

export const SOURCE_EXTENSIONS = [".ts", ".tsx"];

/** A .ts / .tsx of the workspace: not a declaration file, not somebody else's package. */
export function isSource(file) {
    return /\.tsx?$/.test(file) && !file.endsWith(".d.ts") && !file.includes("/node_modules/");
}

/**
 * @param {string} [outDir]  the folder tspc emits into, in every package. Default "dist".
 * Paths go in and come out with forward slashes.
 */
export function sourcePaths(outDir = "dist") {
    const marker = "/" + outDir + "/";
    const sourceOf = new Map();
    const packageOf = new Map();

    function packageRoot(directory) {
        let root = packageOf.get(directory);
        if (root === undefined) {
            const parent = path.posix.dirname(directory);
            root = existsSync(directory + "/package.json") ? directory : parent == directory ? null : packageRoot(parent);
            packageOf.set(directory, root);
        }
        return root;
    }

    return {
        /** The .js a source is emitted to. A source reached by a relative import never went through dist. */
        emittedTwin(file) {
            const root = packageRoot(path.posix.dirname(file));
            return root == null ? null : root + marker + file.slice(root.length + 1).replace(/\.tsx?$/, ".js");
        },

        /** The .ts / .tsx an emitted .js was compiled from, if it is still there. */
        sourceTwin(file) {
            let source = sourceOf.get(file);
            if (source !== undefined)
                return source;

            source = null;
            const normalized = file.replaceAll("\\", "/");
            const at = normalized.lastIndexOf(marker);
            if (at != -1 && normalized.endsWith(".js") && !normalized.slice(at).includes("/node_modules/")) {
                const base = normalized.slice(0, at) + "/" + normalized.slice(at + marker.length, -".js".length);
                source = SOURCE_EXTENSIONS.map(extension => base + extension).find(candidate => existsSync(candidate)) ?? null;
            }
            sourceOf.set(file, source);
            return source;
        },
    };
}
