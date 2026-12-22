import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as ast from "typescript/ast";
import { serverFS } from "typescript/fs";
import {
    API, DiagnosticCategory, ModuleKind, ModuleResolutionKind, ScriptTarget, SymbolFlags,
    type Diagnostic, type Program, type RawCompilerOptions,
} from "typescript/sync";
import { transformSource } from "quote-transformer";
import type { CompileError, DynamicClientModule } from "../data/DynamicPanel";

// Port of Signum.Dynamic's `DynamicLogic.CompileDynamicCode` — the half that turns GENERATED SOURCE into
// live types.
//
// Signum writes C# into a `CodeGen` directory, compiles it with Roslyn against the app's assemblies, loads
// the resulting assembly, and restarts the application so the schema is rebuilt with the new types in it.
// altea does the same three steps with the TypeScript compiler, and the one that needs saying is the
// middle one:
//
//   1. WRITE the generated `.ts` files into a CodeGen directory (readable, diffable, in source control if
//      the app wants — Signum's whole reason for generating source rather than building types in memory);
//   2. COMPILE them: type-check with a TypeScript program, then **rewrite each module with the
//      quote-transformer** and transpile it. The rewrite is what makes generated code a first-class altea
//      citizen: it writes `@field({ typeName … })` from a type annotation, stamps `__fileInfo`, completes
//      `init()` / `registerEnum()` with their names, and turns a `q(…)` lambda into the expression TREE the
//      LINQ provider needs. Generated code that skipped it would compile and then be invisible to
//      reflection and unquotable in a query. It is the same text rewrite every source file goes through;
//   3. LOAD each emitted module so its top-level `registerType(...)` calls run, which is what puts the type
//      in the reflection registries.
//
// Divergences from Signum:
//  - Roslyn's `MetadataReference` list becomes ordinary module RESOLUTION: generated code imports
//    `@altea/altea/data/entity` and TypeScript finds it through the app's node_modules, so there is no list
//    to maintain. What an app must still say is where ITS OWN modules live, because an app is not installed
//    as a package — the `typesPaths` option, the same accommodation @altea/altea-eval documents.
//  - Signum compiles to an in-memory assembly and loads it into a fresh `AssemblyLoadContext`. There is no
//    JS counterpart and no need for one: a module here is a closure. The emitted `.js` is written to disk
//    beside its source (so a stack trace points at something real) and loaded with `import()`, which is
//    what makes it share the SAME module instances as the rest of the server — Node keys its ESM cache by
//    resolved URL, so the generated module's `@altea/altea/data/reflection` IS the one the process already
//    holds. A second copy would register the new type into registries nobody reads.
//  - the emit is ESM, as the application's own modules are: a generated module is loaded with `import()`
//    and shares module instances with the rest of the server only as an ES module.
//  - a compile failure is DATA, not an exception: the caller stores it on the row and the panel shows it,
//    exactly as Signum surfaces its Roslyn diagnostics.
//  - generated code runs IN PROCESS with the server's rights, as Signum's Roslyn-compiled C# does. There is
//    no sandbox; authoring is gated by the owning entity's Save operation and by DynamicPanelPermission.

/** What a caller hands over: one generated module. */
export interface GeneratedModule {
    /** Path RELATIVE to the code-gen directory, with extension — e.g. `"Entities/Customer.ts"`. */
    fileName: string;
    /** The TypeScript source, as generated. */
    content: string;
    /** A DATA module: the browser loads it too (DynamicClientModules), so its types exist on the client. */
    client?: boolean;
}

export interface DynamicCodeCompilerOptions {
    /**
     * Where the generated `.ts` (and emitted `.js`) live — the `CodeGen` folder.
     *
     * Inside the APP's own directory, because two things resolve from it: `node_modules` (so generated code
     * can import `@altea/*`), and the transformer's `__fileInfo`, which walks up to the nearest
     * package.json — so a generated type reports the app as its owning package, which is what it is.
     */
    codeGenDirectory: string;
    /**
     * Where an app's OWN modules' types live, by import specifier — e.g.
     * `{ "eastwind/app/orders/Order.data": "D:/…/eastwind/app/orders/Order.data.ts" }`.
     *
     * Needed for the same reason @altea/altea-eval needs it: nothing depends on an app, so there is no
     * node_modules entry for TypeScript to follow. A `@altea/*` specifier needs no entry.
     */
    typesPaths?: { [specifier: string]: string };
    /**
     * Where a whole PACKAGE's sources live, by package name — e.g. `{ eastwind: "D:/…/eastwind" }`.
     *
     * The same accommodation as `typesPaths` and the one an APP actually needs: nothing depends on an
     * app, so TypeScript cannot resolve `eastwind/app/shippers/Shipper.data` — and listing every module by
     * hand is not a thing anyone would keep in step. A root maps the whole subtree at once.
     */
    typesRoots?: { [packageName: string]: string };
    /** Merged over the defaults, which mirror altea's `presets/base.json`. */
    compilerOptions?: RawCompilerOptions;
}

export type { CompileError };

export interface CompileOptions {
    /**
     * Where a name the source uses WITHOUT importing it comes from — a specifier relative to the code-gen
     * directory, or undefined to leave it unresolved. Hand-written source (a DynamicType's modules) relies on
     * it; generated source imports everything itself and needs none.
     */
    implicitImports?: (name: string, fileName: string) => string | undefined;
}

export interface DynamicCompilationResult {
    /** Empty when every module compiled AND loaded. */
    errors: CompileError[];
    /** The files written, relative to the code-gen directory — what the panel lists. */
    written: string[];
    /**
     * Each loaded module's namespace object, by the file name it was generated as.
     *
     * This is where the port gets SIMPLER than Signum: it finds the generated starter by loading the
     * assembly and searching its types for one called `CodeGenStarter`, then invoking a `Start` method
     * through reflection. A module's exports are the same thing, already in hand and typed.
     */
    modules: Map<string, Record<string, unknown>>;
    /** The `client` modules, compiled exactly as loaded here and re-emitted as CommonJS for the browser. */
    clientModules: DynamicClientModule[];
}

export namespace DynamicCodeCompiler {

    let options: DynamicCodeCompilerOptions | undefined;

    // TypeScript is the native compiler, driven through its API: one process, started by the first
    // compilation. The generated modules are read out of `contents` through the filesystem callbacks, so
    // `check` compiles without writing anything.
    let typescript: API | undefined;
    let contents = new Map<string, string>();

    export function configure(opts: DynamicCodeCompilerOptions): void {
        typescript?.close();
        typescript = undefined;
        options = opts;
    }

    function compilerApi(): API {
        const directory = toTsPath(options!.codeGenDirectory);
        return typescript ??= new API({
            cwd: options!.codeGenDirectory,
            fs: {
                readFile: fileName => contents.get(fileName) ?? serverFS.useOS,
                fileExists: fileName => contents.has(fileName) ? true : serverFS.useOS,
                // The code-gen directory exists for the compiler even before anything was written to it.
                directoryExists: directoryName => directoryName === directory ? true : serverFS.useOS,
                getAccessibleEntries: serverFS.useOS,
                realpath: serverFS.useOS,
                stat: serverFS.useOS,
                writeFile: serverFS.noop,
                removeFile: serverFS.noop,
            },
        });
    }

    /** A source file parsed on its own, for code that only reads its shape. Valid inside `read`. */
    export function parse<T>(fileName: string, text: string, read: (source: ast.SourceFile) => T): T {
        using lease = (typescript ?? parser()).createSourceFile(fileName, text);
        return read(lease.sourceFile);
    }

    let parserApi: API | undefined;
    const parser = (): API => options != null ? compilerApi() : parserApi ??= new API();

    export function isConfigured(): boolean {
        return options != null;
    }

    /**
     * The import specifier a generated module should use for a type declared in `packageName`'s
     * `fileName` — the ONE place that decision lives, since every generator here needs it.
     *
     * A `@altea/*` package resolves as an ordinary bare specifier, through the app's node_modules. A
     * package configured via {@link DynamicCodeCompilerOptions.typesRoots} — i.e. the APP itself — does
     * NOT: TypeScript can be told where its types are, but the EMITTED JavaScript keeps whatever
     * specifier was written, and Node cannot resolve a bare `eastwind/...` because nothing installed it.
     * So such a specifier is emitted RELATIVE to the code-gen directory, which Node resolves fine
     * (extensionless, as altea's own compiled output already is — the register hook handles it).
     */
    export function specifierFor(packageName: string, fileName: string): string {
        assertConfigured();
        const withoutExtension = fileName.replace(/.tsx?$/, "");

        const root = options!.typesRoots?.[packageName];
        if (root == null)
            return packageName + "/" + withoutExtension;

        const relative = path.relative(options!.codeGenDirectory, path.join(root, withoutExtension));
        const forward = toTsPath(relative);
        return forward.startsWith(".") ? forward : "./" + forward;
    }

    export function codeGenDirectory(): string {
        assertConfigured();
        return options!.codeGenDirectory;
    }

    function assertConfigured(): void {
        if (options == null)
            throw new Error("DynamicCodeCompiler is not configured. Call DynamicCodeCompiler.configure({ codeGenDirectory }) "
                + "from the app's Starter, before DynamicLogic.start.");
    }

    /**
     * FORWARD slashes: TypeScript normalises every path it handles, so a Windows `path.join` result would
     * never match the file name a Program hands back to `getSourceFile`.
     */
    function toTsPath(p: string): string {
        return p.split(path.sep).join("/");
    }

    /**
     * Write the generated modules, compile them (transformer applied), and
     * load them so their registrations run.
     *
     * Nothing is loaded unless EVERY module compiled — a half-registered schema is worse than none, and it
     * is what Signum's all-or-nothing assembly load gives.
     */
    export async function compileAndLoad(modules: GeneratedModule[], compileOptions?: CompileOptions): Promise<DynamicCompilationResult> {
        assertConfigured();

        const dir = options!.codeGenDirectory;
        fs.mkdirSync(dir, { recursive: true });

        // 1. COMPILE, with the quote-transformer in the emit pipeline.
        const { errors, emitted, sources } = compileInMemory(modules, compileOptions);

        // 2. WRITE, for the reason Signum has a CodeGen folder: the source is the thing an author reads when
        //    a generated type misbehaves. Written as COMPILED — with the imports the implicit pass added — so
        //    a line a diagnostic names is the line in the file.
        const written: string[] = [];
        for (const m of sources) {
            const abs = path.join(dir, m.fileName);
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, m.content, "utf8");
            written.push(m.fileName);
        }

        const loaded = new Map<string, Record<string, unknown>>();
        if (errors.length > 0)
            return { errors, written, modules: loaded, clientModules: [] };

        // 3. LOAD, in the order the caller gave — a generated type may reference an earlier one.
        try {
            for (const [jsPath, text] of emitted) {
                fs.writeFileSync(jsPath, text, "utf8");
                loaded.set(relative(jsPath).replace(/.js$/, ".ts"), await loadModule(jsPath));
            }
        } catch (e) {
            // A throw here is a generated module failing at LOAD (a bad decorator argument, a duplicate
            // type name) — a compile result, not a server fault.
            errors.push({
                fileName: "", line: 0, sourceLine: "",
                message: e instanceof Error ? e.message : String(e),
            });
        }

        return { errors, written, modules: loaded, clientModules: errors.length > 0 ? [] : toClientModules(modules, emitted) };
    }

    /**
     * The browser has no module loader for code that arrives at run time, and the modules it would import
     * are inside a bundle, not addressable by specifier. CommonJS turns every import into a `require` call,
     * which the client answers from what it already has (client/DynamicClientModules). The input is the JS
     * the server loaded — quote-transformed once, so both tiers run the same code.
     */
    function toClientModules(modules: GeneratedModule[], emitted: Map<string, string>): DynamicClientModule[] {
        const client = new Set(modules.filter(m => m.client).map(m => m.fileName));
        const result: DynamicClientModule[] = [];
        for (const [jsPath, text] of emitted) {
            const fileName = relative(jsPath).replace(/.js$/, ".ts");
            if (!client.has(fileName))
                continue;
            const code = compilerApi().transpileModule(text, {
                fileName: jsPath,
                compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022, allowJs: true },
            }).outputText;
            result.push({ fileName, code });
        }
        return result;
    }

    /**
     * Compile without writing or loading anything — Signum's in-memory "Check": what a restart WOULD
     * report, asked of the running process, which keeps the modules it loaded at startup.
     */
    export function check(modules: GeneratedModule[], compileOptions?: CompileOptions): { errors: CompileError[]; sources: GeneratedModule[] } {
        assertConfigured();
        const { errors, sources } = compileInMemory(modules, compileOptions);
        return { errors, sources };
    }

    /**
     * Type-check, then rewrite and transpile each module — into memory, keyed by the `.js` path beside each source.
     * `sources` are the modules as compiled: with whatever imports the implicit pass wrote.
     */
    function compileInMemory(modules: GeneratedModule[], compileOptions: CompileOptions | undefined):
        { errors: CompileError[]; emitted: Map<string, string>; sources: GeneratedModule[] } {

        const emitted = new Map<string, string>();
        if (modules.length === 0)
            return { errors: [], emitted, sources: [] };

        const pathOf = (m: GeneratedModule): string => toTsPath(path.join(options!.codeGenDirectory, m.fileName));
        contents = new Map<string, string>(modules.map(m => [pathOf(m), m.content]));

        const settings: RawCompilerOptions = {
            ...defaultCompilerOptions(),
            ...options!.compilerOptions,
            // ESM, as the application's own modules are — see the header on why this is not interchangeable.
            module: ModuleKind.ESNext,
            noEmit: true,
        };

        const api = compilerApi();
        const rootNames = [...contents.keys()];
        const build = (): Program => {
            using resolver = api.createModuleResolver(settings, { moduleResolutions: { fallback: "resolve", entries: appModules() } });
            return api.createProgram(rootNames, settings, { moduleResolver: resolver });
        };

        let program = build();
        try {
            if (compileOptions?.implicitImports != null) {
                const added = addImplicitImports(program, rootNames, contents, compileOptions.implicitImports);
                if (added != null) {
                    contents = added;
                    program.dispose();
                    program = build();
                    const typed = markTypeOnlyImports(program, rootNames, contents);
                    if (typed != null) {
                        contents = typed;
                        program.dispose();
                        program = build();
                    }
                }
            }

            const sources = modules.map(m => ({ fileName: m.fileName, content: contents.get(pathOf(m)) ?? m.content }));

            const errors: CompileError[] = [];
            for (const rootName of rootNames)
                errors.push(...diagnosticsOf(program, rootName));

            if (errors.length > 0)
                return { errors, emitted, sources };

            for (const rootName of rootNames) {
                const text = contents.get(rootName)!;
                try {
                    const rewritten = transformSource(rootName, text, api);
                    if (rewritten.errors.length > 0) {
                        errors.push(...rewritten.errors.map(e => ({
                            fileName: relative(rootName), line: e.line, message: e.message, sourceLine: text.split("\n")[e.line - 1] ?? "",
                        })));
                        continue;
                    }
                    emitted.set(rootName.replace(/\.tsx?$/, ".js"), api.transpileModule(rewritten.code, {
                        fileName: rootName,
                        compilerOptions: { ...settings, noEmit: false },
                    }).outputText);
                } catch (e) {
                    // The quote-transformer THROWS on a misuse it detects (two registration decorators…).
                    errors.push({ fileName: relative(rootName), line: 0, sourceLine: "", message: e instanceof Error ? e.message : String(e) });
                }
            }

            return { errors, emitted, sources };
        }
        finally {
            program.dispose();
        }
    }

    // ---- The implicit-import pass --------------------------------------------------------------------------
    //
    // The same idea as @altea/altea-eval's: source names `Entity` or `OrderEntity` without importing it, and
    // the compiler asks TypeScript which names it could not resolve and writes the import for each. Asking
    // TypeScript ("cannot find name X") rather than scanning is what makes it right in every position — a
    // type argument, a decorator, a heritage clause.

    /** "Cannot find name", the same with a suggestion, and "cannot find namespace" (`Temporal.PlainDate`). */
    const unresolvedCodes = new Set([2304, 2552, 2503]);

    /** The contents with the missing imports prepended, or null when nothing was missing. */
    function addImplicitImports(program: Program, rootNames: readonly string[], contents: Map<string, string>,
        resolve: (name: string, fileName: string) => string | undefined): Map<string, string> | null {

        const next = new Map(contents);
        let changed = false;

        for (const rootName of rootNames) {
            const text = contents.get(rootName);
            if (text == null)
                continue;

            const fileName = relative(rootName);
            const bySpecifier = new Map<string, Set<string>>();
            for (const d of program.getSemanticDiagnostics(rootName)) {
                if (!unresolvedCodes.has(d.code))
                    continue;
                const name = text.slice(d.pos, d.end);
                const specifier = resolve(name, fileName);
                if (specifier == null)
                    continue;
                let names = bySpecifier.get(specifier);
                if (names == null)
                    bySpecifier.set(specifier, names = new Set());
                names.add(name);
            }

            if (bySpecifier.size === 0)
                continue;

            const lines = [...bySpecifier]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([specifier, names]) => `import { ${[...names].sort().join(", ")} } from "${specifier}";`);
            next.set(rootName, lines.join("\n") + "\n" + text);
            changed = true;
        }

        return changed ? next : null;
    }

    /**
     * Re-write as `import { type X }` every added name that has no RUNTIME value (`int`, `ExecuteSymbol`).
     * Not cosmetic: under the ESM emit such an import survives into the JavaScript, and the module then fails
     * to LOAD on an export that does not exist. Returns null when every import is a value.
     */
    function markTypeOnlyImports(program: Program, rootNames: readonly string[], contents: Map<string, string>): Map<string, string> | null {
        const checker = program.getProject().checker;
        const next = new Map(contents);
        let changed = false;

        for (const rootName of rootNames) {
            const source = program.getSourceFile(rootName);
            if (source == null)
                continue;

            let text = source.text;
            // Right to left, so an edit does not move the positions of the ones still to make.
            const edits: number[] = [];
            for (const statement of source.statements) {
                if (!ast.isImportDeclaration(statement))
                    break;          // the added imports come first
                const bindings = statement.importClause?.namedBindings;
                if (bindings == null || !ast.isNamedImports(bindings))
                    continue;
                for (const element of bindings.elements) {
                    if (element.isTypeOnly)
                        continue;
                    const symbol = checker.getSymbolAtLocation(element.name);
                    if (symbol == null)
                        continue;
                    const target = symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
                    if ((target.flags & SymbolFlags.Value) === 0)
                        edits.push(element.getStart(source));
                }
            }

            if (edits.length === 0)
                continue;
            for (const position of edits.sort((a, b) => b - a))
                text = text.slice(0, position) + "type " + text.slice(position);
            next.set(rootName, text);
            changed = true;
        }

        return changed ? next : null;
    }

    function defaultCompilerOptions(): RawCompilerOptions {
        // altea's `presets/base.json`, minus the project-reference machinery — the same list
        // @altea/altea-eval uses, for the same reason: generated code must be checked under the rules the
        // hand-written code is checked under.
        return {
            target: ScriptTarget.ES2022,
            lib: ["lib.es2022.d.ts", "lib.esnext.disposable.d.ts"],
            moduleResolution: ModuleResolutionKind.Bundler,
            strict: true,
            strictPropertyInitialization: false,
            experimentalDecorators: true,
            esModuleInterop: true,
            skipLibCheck: true,
            types: [],
        };
    }

    /**
     * Where the app's OWN modules named by the generated code are. TypeScript cannot find them (an app is
     * not a package), so the app says where: a per-package ROOT is tried first, since that is what an app
     * configures, and an exact path wins if one was given for the specifier. Everything else resolves the
     * normal way.
     */
    function appModules(): { moduleName: string; result: { resolvedFileName: string } }[] {
        const specifiers = new Set<string>();
        for (const text of contents.values())
            for (const match of text.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g))
                specifiers.add(match[1]);

        const entries: { moduleName: string; result: { resolvedFileName: string } }[] = [];
        for (const moduleName of specifiers) {
            const declared = options!.typesPaths?.[moduleName] ?? resolveInRoots(moduleName);
            if (declared != null)
                entries.push({ moduleName, result: { resolvedFileName: toTsPath(declared) } });
        }
        return entries;
    }

    /** `eastwind/app/shippers/Shipper.data` → `<root of "eastwind">/app/shippers/Shipper.data.ts`, if it exists. */
    function resolveInRoots(specifier: string): string | undefined {
        const roots = options!.typesRoots;
        if (roots == null)
            return undefined;

        for (const [packageName, root] of Object.entries(roots)) {
            if (specifier !== packageName && !specifier.startsWith(packageName + "/"))
                continue;

            const tail = specifier === packageName ? "index" : specifier.slice(packageName.length + 1);
            for (const candidate of [tail + ".ts", tail + ".tsx", tail + ".d.ts", tail + "/index.ts"]) {
                const full = path.join(root, candidate);
                if (fs.existsSync(full))
                    return full;
            }
        }

        return undefined;
    }

    function diagnosticsOf(program: Program, rootName: string): CompileError[] {
        return [
            ...program.getSyntacticDiagnostics(rootName),
            ...program.getSemanticDiagnostics(rootName),
        ]
            .filter(d => d.category === DiagnosticCategory.Error)
            .map(toCompileError);
    }

    function toCompileError(d: Diagnostic): CompileError {
        const text = d.fileName == null ? undefined : contents.get(d.fileName);
        const line = text == null ? d.startPosition?.line ?? 0 : text.slice(0, d.pos).split("\n").length - 1;
        return {
            fileName: d.fileName == null ? "" : relative(d.fileName),
            line: line + 1,
            message: d.text,
            sourceLine: text?.split("\n")[line] ?? "",
        };
    }

    function relative(absolute: string): string {
        return toTsPath(path.relative(options!.codeGenDirectory, absolute));
    }

    /**
     * Load an emitted module so its top-level registrations run.
     *
     * `import()` rather than a hand-rolled loader, because sharing module IDENTITY with the rest of the
     * process is the whole requirement: a generated type must register itself into the reflection
     * registries the server reads, and Node's ESM cache is keyed by resolved URL — so the generated
     * module's `@altea/altea/data/reflection` is literally the same instance. It also means generated code
     * resolves specifiers exactly as the app does (through the app's node_modules and its register hook),
     * with no allow-list to keep in step.
     *
     * A cache-busting query is appended so a RECOMPILE within one process loads the new text; Node would
     * otherwise serve the first version for the life of the process. (Signum restarts instead, which is
     * also what altea does for a schema change — this only matters for a compile that is retried.)
     */
    // The plain URL, which is what one generated module importing another (`./Pizza`) resolves to. A
    // cache-busting query made it a SECOND module instance: two PizzaEntity classes, the schema holding one
    // and the deserializer resolving the other ("not registered in TypeLogic" on save). A process loads
    // its dynamic code once; new code means a restart.
    async function loadModule(jsPath: string): Promise<Record<string, unknown>> {
        const url = pathToFileURL(jsPath).href;
        return await import(url) as Record<string, unknown>;
    }
}
