// Node module hooks that run the SOURCES of the workspace: `tsc -b` is only the type check and emits no
// JavaScript. The counterpart of vite.source.mjs for a plain node process (the API host, the terminal).
//
// resolve  Every package exports `./dist/**.js`, and those files are not built. A specifier of a workspace
//          package is answered from its `exports` with the .ts that stands behind the named file; a
//          relative specifier written in a source is answered from the sources directly. Either way a
//          module has ONE identity, its source URL.
// load     The quote rewrite and then TypeScript's per-file emit (quote-transformer/transformSource). Not
//          node's own type stripping: it does no decorators, no quoting, and no `accessor`.
//
// `import.meta.url` is replaced by the URL of the .js the module is emitted to. Packages find the resources
// beside them by counting folders from there (`dist/server/x.js` → `../../server/Icons`).
//
// Transforming is ~1000× slower than reading, and the terminal loads about 2400 modules, so the result is
// kept on disk: one file per source, valid while the source's size and mtime and the transformer are the
// same. With a warm cache neither the transformer nor TypeScript is loaded at all.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve as resolveEmitted } from "./loader.mjs";
import { isSource, sourcePaths } from "./sourcePaths.mjs";

const RELATIVE = /^(?:\.{1,2}\/|\/|[a-zA-Z]:[\\/])/;
const LOADABLE = /\.(?:[mc]?js|json|node|wasm)$/;
const SOURCE_CANDIDATES = [".ts", ".tsx", "/index.ts", "/index.tsx"];

const require = createRequire(import.meta.url);
const { sourceTwin, emittedTwin, packageSource } = sourcePaths();

export function resolve(specifier, context, nextResolve) {
    const file = fileOf(specifier, context.parentURL);
    if (file != null && !file.includes("/node_modules/")) {
        const source = sourceFor(file);
        if (source != null)
            return { url: pathToFileURL(source).href, format: "module", shortCircuit: true };
    }

    if (file == null && context.parentURL?.startsWith("file:")) {
        const source = packageSource(specifier, path.posix.dirname(fileURLToPath(context.parentURL).replaceAll("\\", "/")));
        if (source != null)
            return { url: pathToFileURL(source).href, format: "module", shortCircuit: true };
    }

    const resolved = resolveEmitted(specifier, context, nextResolve);
    if (!resolved.url.startsWith("file:"))
        return resolved;

    if (transformer == undefined && !loadingTransformer && (resolved.url == TRANSFORMER_URL || resolved.url.includes(TYPESCRIPT_PACKAGE)))
        loadTransformer();

    const twin = sourceTwin(fileURLToPath(resolved.url));
    return twin == null ? resolved : { ...resolved, url: pathToFileURL(twin).href, format: "module" };
}

export function load(url, context, nextLoad) {
    if (!url.startsWith("file:"))
        return nextLoad(url, context);

    const file = fileURLToPath(url).replaceAll("\\", "/");
    if (!isSource(file))
        return nextLoad(url, context);

    return { format: "module", source: javaScriptOf(file), shortCircuit: true };
}

/** The path a relative specifier, an absolute one or a file URL names; null for a package specifier. */
function fileOf(specifier, parentURL) {
    if (specifier.startsWith("file:"))
        return fileURLToPath(specifier).replaceAll("\\", "/");
    if (!RELATIVE.test(specifier))
        return null;
    if (specifier.startsWith("."))
        return parentURL?.startsWith("file:") ? path.resolve(path.dirname(fileURLToPath(parentURL)), specifier).replaceAll("\\", "/") : null;
    return path.resolve(specifier).replaceAll("\\", "/");
}

function sourceFor(file) {
    if (isSource(file))
        return existsSync(file) ? file : null;
    if (file.endsWith(".js"))
        return sourceTwin(file);
    if (LOADABLE.test(file))
        return null;
    for (const candidate of SOURCE_CANDIDATES)
        if (existsSync(file + candidate))
            return file + candidate;
    return sourceTwin(file + ".js") ?? sourceTwin(file + "/index.js");
}

// The transformer is loaded with `require`, because a hook is synchronous. If the application imports it
// too (the runtime compilers do), or TypeScript's own modules, node would be half-way through loading
// them when a hook needs them: "Cannot require() ES Module … not yet fully loaded". So the first time
// anything resolves to one of them, it is loaded here, whole, before node starts on it.
const TRANSFORMER_URL = pathToFileURL(require.resolve("quote-transformer/transformSource")).href;
const TYPESCRIPT_PACKAGE = "/node_modules/typescript/";
let transformer;
let loadingTransformer = false;

function loadTransformer() {
    if (transformer != undefined)
        return transformer;
    loadingTransformer = true;
    try {
        return transformer = require("quote-transformer/transformSource");
    } finally {
        loadingTransformer = false;
    }
}

let cache;

function cacheSetup() {
    if (cache !== undefined)
        return cache;

    const directory = path.dirname(fileURLToPath(TRANSFORMER_URL));
    const stamp = ["transformSource.js", "rewrite.js"]
        .map(name => statSync(path.join(directory, name)).mtimeMs)
        .concat(require("typescript/package.json").version, statSync(fileURLToPath(import.meta.url)).mtimeMs)
        .join("|");

    const modules = path.join(process.cwd(), "node_modules");
    const cacheDirectory = path.join(existsSync(modules) ? path.join(modules, ".cache") : tmpdir(), "altea-source");
    mkdirSync(cacheDirectory, { recursive: true });
    return cache = { stamp, directory: cacheDirectory };
}

const KEY_LINE = "\n//altea-source ";

function javaScriptOf(file) {
    const { stamp, directory } = cacheSetup();
    const stat = statSync(file);
    const key = createHash("sha1").update(`${stamp}|${stat.size}|${stat.mtimeMs}`).digest("hex");
    const cached = path.join(directory, createHash("sha1").update(file).digest("hex") + ".js");

    try {
        const code = readFileSync(cached, "utf8");
        if (code.includes(KEY_LINE + key + "\n"))
            return code;
    } catch { /* not cached yet */ }

    const code = compile(file, KEY_LINE + key);
    try {
        const temporary = cached + "." + process.pid;
        writeFileSync(temporary, code);
        renameSync(temporary, cached);
    } catch { /* a read-only disk costs time, not correctness */ }
    return code;
}

function compile(file, keyLine) {
    const { transformSource, emitSource } = loadTransformer();

    let text = readFileSync(file, "utf8");
    if (text.includes("import.meta.url")) {
        const emitted = emittedTwin(file);
        if (emitted != null)
            text = text.replaceAll("import.meta.url", JSON.stringify(pathToFileURL(emitted).href));
    }

    const quoted = transformSource(file, text);
    if (quoted.errors.length > 0) {
        const first = quoted.errors[0];
        throw new SyntaxError(`${file}:${first.line}:${first.column} ${first.message}`);
    }

    // The quote rewrite keeps every line where it was, so the emit's map is accurate to the line.
    const { code, map } = emitSource(file, quoted.code);
    map.sources = [pathToFileURL(file).href];
    return code + keyLine + "\n//# sourceMappingURL=data:application/json;base64," + Buffer.from(JSON.stringify(map)).toString("base64") + "\n";
}
