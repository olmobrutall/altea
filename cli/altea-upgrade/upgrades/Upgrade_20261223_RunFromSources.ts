import { UpgradeBase } from "../UpgradeRunner.ts";
import type { UpgradeContext } from "../UpgradeContext.ts";
import { WarningLevel, type CodeFile } from "../CodeFile.ts";

// Nothing runs compiled JavaScript any more. The quote rewrite needs no type information, so it is done
// per file where the file is loaded: `alteaSource()` (@altea/altea/vite.source.mjs) for vite, and
// `@altea/altea/register.source.mjs` for plain node. `dist` then only holds declarations.
//
//  - vite.server / vite.terminal / vite.client config: `...alteaSource()` among the plugins, and the entry
//    named by its SOURCE. vite.emittedJs.ts, which chained the source maps of the emitted JS, is deleted.
//  - index.html: the client entry is `/app/main.client.ts`.
//  - scripts/withEnv.mjs and .vscode/launch.json: the server and the terminal start from their sources
//    through the source loader.
//
// Warning level: an application may have reshaped any of these files. A replacement that finds nothing is
// reported and the rest is still applied, so what is left to do by hand is exactly what was reported.
//
// AFTERWARDS, by hand: delete every `dist` folder once (the application's and each altea package's), so
// no stale JavaScript is left beside the declarations.

export default class Upgrade_20261223_RunFromSources extends UpgradeBase {
    get description(): string { return "Run from the sources: alteaSource() in the vite configs, register.source.mjs for node, entries named by their .ts"; }

    execute(uctx: UpgradeContext): void {
        const block = (file: CodeFile, from: string, to: string): void =>
            file.replaceBlock(uctx.replaceApplicationName(from), uctx.replaceApplicationName(to));

        uctx.changeCodeFile("eastwind/vite.server.config.ts", file => {
            if (file.contains("vite.source.mjs"))
                return;
            block(file, `import { chainEmittedSourcemaps } from "./vite.emittedJs";`, `import { alteaSource } from "@altea/altea/vite.source.mjs";`);
            block(file, `// Server bundle. Runs AFTER \`tspc -b\` has emitted the transformed logic JS.
// Vite/Rollup bundles the emitted plain JS (logic + entities layers, plus the
// @altea/* workspace packages) into one flat ESM file — no raw .ts or
// per-package dist resolution at runtime.`, `// Server bundle. Vite/Rollup bundles the SOURCES (logic + entities layers, plus the @altea/* workspace
// packages) into one flat ESM file; alteaSource() answers each package import
// with its source and quotes the lambdas.`);
            block(file, `plugins: [chainEmittedSourcemaps()],`, `plugins: [...alteaSource()],`);
            block(file, `ssr: "dist/app/webServer.server.js",`, `ssr: "app/webServer.server.ts",`);
        }, WarningLevel.Warning);

        uctx.changeCodeFile("eastwind/vite.terminal.config.ts", file => {
            if (file.contains("vite.source.mjs"))
                return;
            block(file, `import { chainEmittedSourcemaps } from "./vite.emittedJs";`, `import { alteaSource } from "@altea/altea/vite.source.mjs";`);
            block(file, `// Terminal bundle. Runs AFTER \`tspc -b\` has emitted the transformed JS — the quote-transformer's \`__quoted\`
// trees exist only in tspc output, so the bundler consumes dist/*.js and NEVER the .ts (vite's own esbuild
// transform would strip them silently, the same trap the e2e suite avoids by pointing Playwright at dist).`, `// Terminal bundle, built from the SOURCES: alteaSource() redirects each emitted dist/**.js to the .ts it
// was compiled from and quotes the lambdas before vite strips the types. It also pins \`import.meta.url\` to
// the emitted file's URL, because the modules that read a resource beside themselves (terminalFile.ts,
// altea-agent's Skills/, …) count folders from dist/. The bundle therefore carries absolute paths from the
// machine that built it: a local run artifact, not something to copy elsewhere.`);
            block(file, `// Why bundle: the terminal host loads ~2.4k separate dist modules before its first statement runs. On`, `// Why bundle: the terminal host loads ~2.4k separate modules before its first statement runs. On`);
            block(file, `// \`--import @altea/altea/register.mjs\` to run it either: every extensionless relative import is resolved at
// BUILD time, so the loader hook has nothing left to fix up.`, `// \`--import @altea/altea/register.source.mjs\` to run it either: everything is resolved and rewritten at
// BUILD time.`);
            block(file, `plugins: [chainEmittedSourcemaps({ pinImportMetaUrl: true })],`, `plugins: [...alteaSource({ pinImportMetaUrl: true })],`);
            block(file, `ssr: "dist/terminal/terminal.js",`, `ssr: "terminal/terminal.ts",`);
        }, WarningLevel.Warning);

        uctx.changeCodeFile("eastwind/vite.client.config.ts", file => {
            if (file.contains("vite.source.mjs"))
                return;
            block(file, `import react from "@vitejs/plugin-react";
`, `import react from "@vitejs/plugin-react";
import { alteaSource } from "@altea/altea/vite.source.mjs";
`);
            block(file, `// Client (SPA) bundle. Consumes the transformer-emitted JS of the core/spa
// layers (kept fresh by \`tspc -b --watch\`); Vite never runs the transformer.`, `// Client (SPA) bundle, built from the SOURCES: alteaSource() redirects every workspace module to the .ts
// it was compiled from and applies the quote rewrite to it. \`tsc -b\` is only the type check here.`);
            // alteaSource() goes first: it has to answer an import before any other plugin resolves it.
            file.replaceWith(/^(\s*)plugins: \[(?!\.\.\.alteaSource)/m, (_m, indent) => `${indent}plugins: [...alteaSource(), `);
        }, WarningLevel.Warning);

        uctx.deleteFile("eastwind/vite.emittedJs.ts", WarningLevel.None);

        uctx.changeCodeFile("eastwind/index.html", file => {
            if (file.contains(`src="/app/main.client.ts"`))
                return;
            file.warningLevel = WarningLevel.None;
            block(file, `    <!-- The transformer-emitted client (tspc -b [--watch]); Vite bundles the dist output, it does NOT
         run the quote-transformer, so quoted lambdas (token(a=>…)) must come pre-transformed from dist. -->
`, `    <!-- The client's source. Vite runs the quote rewrite on it (alteaSource, vite.client.config.ts). -->
`);
            file.warningLevel = WarningLevel.Warning;
            block(file, `src="/dist/app/main.client.js"`, `src="/app/main.client.ts"`);
        }, WarningLevel.Warning);

        uctx.changeCodeFile("eastwind/scripts/withEnv.mjs", file => {
            if (file.contains("register.source.mjs"))
                return;
            block(file, `"@altea/altea/register.mjs", "dist/terminal/terminal.js"]`, `"@altea/altea/register.source.mjs", "terminal/terminal.ts"]`);
            block(file, `"@altea/altea/register.mjs", "dist/app/webServer.server.js"]`, `"@altea/altea/register.source.mjs", "app/webServer.server.ts"]`);

            file.warningLevel = WarningLevel.None;
            block(file, `--env-file=.env.dev dist/terminal/terminal.js`, `--env-file=.env.dev terminal/terminal.ts`);
            block(file, `        // \`tspc -b\` first, as the old terminal:* scripts did: the terminal runs compiled output.`,
                `        // Runs the SOURCES (register.source.mjs); \`tsc -b\` first is the type check.`);
            block(file, `        // The build is not optional: a suite addresses lines and tokens with property LAMBDAS, which mean
        // something only once the quote-transformer has stamped them. vitest runs the .ts files but
        // executes tspc's output for each (see @altea/altea/vitest.shared.mjs), so the build still gates.`,
                `        // vitest runs the suites from the sources (see @altea/altea/vitest.shared.mjs), so the build here is
        // the TYPE CHECK and nothing else. It still gates: a suite that does not type-check does not run.`);
        }, WarningLevel.Warning);

        uctx.changeCodeFile("eastwind/terminal/terminalFile.ts", file => {
            block(file, `(see vite.emittedJs.ts)`, `(see @altea/altea/vite.source.mjs)`);
        }, WarningLevel.None);

        uctx.changeCodeFile("eastwind/app/webServer.server.ts", file => {
            block(file, `// Run: node --import @altea/altea/register.mjs --env-file=.env.postgres dist/webServer.server.js`,
                `// Run: node --import @altea/altea/register.source.mjs --env-file=.env.postgres app/webServer.server.ts`);
        }, WarningLevel.None);

        uctx.changeCodeFile(".vscode/launch.json", file => {
            if (file.contains("register.source.mjs"))
                return;
            file.replace(/"(@altea\/altea|\.)\/register\.mjs"/g, `"$1/register.source.mjs"`);

            // "program": ".../dist/<path>.js" followed by its "outFiles" → the source, and no outFiles: the
            // loader's source maps are inline. Only under the application and altea/altea, whose `dist` is
            // gone; a tool that runs its own compiled output (altea-upgrade) is left alone.
            file.replaceWith(/^([ \t]*)"program": "(\$\{workspaceFolder\}\/(?:[\w-]+|altea\/altea))\/dist\/([^"]+)\.js",\r?\n[ \t]*"outFiles": \[\r?\n[^\]]*\],(\r?\n)/gm,
                (_m, indent, folder, entry, newline) => `${indent}"program": "${folder}/${entry}.ts",${newline}`);

            file.warningLevel = WarningLevel.None;
            block(file, `What keeps the emitted JS vite consumes fresh is the preLaunchTask`, `What keeps the type errors in view is the preLaunchTask`);
            block(file, `so the first page load never reads half-written output.`, `so the session starts from a checked state.`);
        }, WarningLevel.Warning);
    }
}
