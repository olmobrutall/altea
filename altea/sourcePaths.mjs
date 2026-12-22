// Which source a package export or an emitted file stands for, and back. Shared by the hosts that run the
// sources of the workspace although every package exports `./dist/**.js`: vite.source.mjs and
// loader.source.mjs. Those .js files are not built: `tsc -b` emits declarations only.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import * as path from "node:path";

export const SOURCE_EXTENSIONS = [".ts", ".tsx"];

/** A .ts / .tsx of the workspace: not a declaration file, not somebody else's package. */
export function isSource(file) {
    return /\.tsx?$/.test(file) && !file.endsWith(".d.ts") && !file.includes("/node_modules/");
}

/**
 * @param {string} [outDir]  the folder a package's exports name, in every package. Default "dist".
 * Paths go in and come out with forward slashes.
 */
export function sourcePaths(outDir = "dist") {
    const marker = "/" + outDir + "/";
    const sourceOf = new Map();
    const packageOf = new Map();
    const manifestOf = new Map();
    const dependencyOf = new Map();

    function manifest(root) {
        let json = manifestOf.get(root);
        if (json === undefined)
            manifestOf.set(root, json = JSON.parse(readFileSync(root + "/package.json", "utf8")));
        return json;
    }

    /** The folder of the workspace package `name` as seen from `directory`; null for anything installed. */
    function workspacePackage(name, directory) {
        const key = directory + "|" + name;
        let found = dependencyOf.get(key);
        if (found !== undefined)
            return found;

        found = null;
        const own = packageRoot(directory);
        if (own != null && manifest(own).name == name)
            found = own;
        else
            for (let at = directory; ; at = path.posix.dirname(at)) {
                const candidate = at + "/node_modules/" + name;
                if (existsSync(candidate + "/package.json")) {
                    const real = realpathSync(candidate).replaceAll("\\", "/");
                    found = real.includes("/node_modules/") ? null : real;
                    break;
                }
                if (path.posix.dirname(at) == at)
                    break;
            }
        dependencyOf.set(key, found);
        return found;
    }

    function packageRoot(directory) {
        let root = packageOf.get(directory);
        if (root === undefined) {
            const parent = path.posix.dirname(directory);
            root = existsSync(directory + "/package.json") ? directory : parent == directory ? null : packageRoot(parent);
            packageOf.set(directory, root);
        }
        return root;
    }

    const api = {
        /**
         * The source a package specifier stands for, read from the package's `exports` — so the file they
         * name does not have to exist. null when it is not a workspace package or has no source.
         */
        packageSource(specifier, directory) {
            if (!/^(?:@[\w.-]+\/)?[\w.-]+(?:\/|$)/.test(specifier) || specifier.includes(":"))
                return null;
            const name = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
            const root = workspacePackage(name, directory);
            if (root == null)
                return null;
            const target = exportTarget(manifest(root).exports, "." + specifier.slice(name.length));
            return target == null ? null : api.sourceTwin(path.posix.join(root, target));
        },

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
    return api;
}

/** What `exports` maps a subpath to, for the conditions a running host has ("types" is the compiler's). */
function exportTarget(exports, subpath) {
    if (exports == null || typeof exports != "object")
        return subpath == "." && typeof exports == "string" ? exports : null;
    if (!Object.keys(exports).some(key => key.startsWith(".")))
        return subpath == "." ? conditional(exports, "") : null;

    if (subpath in exports)
        return conditional(exports[subpath], "");

    let best = null;
    for (const key of Object.keys(exports)) {
        const star = key.indexOf("*");
        if (star == -1 || !subpath.startsWith(key.slice(0, star)) || !subpath.endsWith(key.slice(star + 1)))
            continue;
        if (best == null || key.length > best.length)
            best = key;
    }
    if (best == null)
        return null;
    const star = best.indexOf("*");
    return conditional(exports[best], subpath.slice(star, subpath.length - (best.length - star - 1)));
}

const CONDITIONS = new Set(["import", "module", "default"]);

function conditional(target, wildcard) {
    if (typeof target == "string")
        return target.replaceAll("*", wildcard);
    if (target == null || typeof target != "object")
        return null;
    for (const [condition, value] of Object.entries(target))
        if (CONDITIONS.has(condition))
            return conditional(value, wildcard);
    return null;
}
