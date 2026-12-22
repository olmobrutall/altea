import { UpgradeBase } from "../UpgradeRunner.js";
import type { UpgradeContext } from "../UpgradeContext.js";
import { WarningLevel, type CodeFile } from "../CodeFile.js";

// The compiler is TypeScript 7, plain `tsc`, and it only checks types: `tsc -b` emits the declarations the
// packages reference each other through and no JavaScript. ts-patch and its `tspc` are gone, because the
// quote-transformer is no longer a compiler plugin (see Upgrade_20261223_RunFromSources).
//
//  - `tspc` becomes `tsc` in scripts, editor tasks, tsconfig comments, the Dockerfile and docs.
//  - `ts-patch` leaves the hoist list in pnpm-workspace.yaml.
//  - the editor tasks say "type-checks" where they said "builds".
//
// AFTERWARDS, by hand: `pnpm install`, which brings TypeScript 7 and drops ts-patch from the lockfile.

export default class Upgrade_20261224_TypeScript7 extends UpgradeBase {
    get description(): string { return "TypeScript 7: tspc becomes tsc and only checks types; ts-patch leaves the workspace"; }

    execute(uctx: UpgradeContext): void {
        const block = (file: CodeFile, from: string, to: string): void =>
            file.replaceBlock(uctx.replaceApplicationName(from), uctx.replaceApplicationName(to));

        // Before the rename below, which would leave nothing of these sentences to find.
        uctx.changeCodeFile(".dockerignore", file => {
            block(file, `# …except the one dist that is SOURCE: quote-transformer is checked in prebuilt, tspc loads it to compile
# everything else.`, `# …except the one dist that is SOURCE: quote-transformer is checked in prebuilt, and vite loads it to
# bundle everything else.`);
        }, WarningLevel.None);

        uctx.changeCodeFile("Dockerfile", file => {
            block(file, `# Every dependency (the build needs vite, tspc, …), then the bundles: tspc -b, the server bundle`,
                `# Every dependency (the build needs vite, tsc, …), then the type check (tsc -b) and the bundles, which
# vite builds from the sources: the server bundle`);
        }, WarningLevel.None);

        uctx.changeCodeFile("pnpm-workspace.yaml", file => {
            file.warningLevel = WarningLevel.None;
            block(file, `#   typescript, ts-patch (tspc) -> altea/quote-transformer`, `#   typescript -> altea/quote-transformer`);
            file.warningLevel = WarningLevel.Warning;
            if (file.contains("'ts-patch'"))
                file.replace(/^[ \t]*- 'ts-patch'\r?\n/m, "");
        }, WarningLevel.Warning);

        uctx.changeCodeFile(".vscode/tasks.json", file => {
            block(file, `"Compiles the transformer, then altea + eastwind (tspc -b).`, `"Compiles the transformer, then type-checks altea + eastwind (tsc -b, declarations only).`);
            block(file, `"Builds the eastwind app layers (data + server + client) and their altea deps.`, `"Type-checks the eastwind app layers (data + server + client) and their altea deps.`);
            block(file, `"Builds the eastwind terminal layer (CLI host + loaders; references data + server).`, `"Type-checks the eastwind terminal layer (CLI host + loaders; references data + server).`);
            block(file, `— keeps emitted JS fresh for vite dev. Does NOT build`, `— reports type errors as you edit; vite dev reads the sources itself. Does NOT check`);
            block(file, `— so the compiled suites the Test Explorer runs stay fresh as you edit.`, `— so the suites are type-checked as you edit (the Test Explorer runs their sources).`);
            block(file, `"Compiles the ts-patch transformer itself (altea/quote-transformer -> dist).`, `"Compiles the quote-transformer itself (altea/quote-transformer -> dist).`);
            block(file, `"Compiles @altea/altea (framework + its internalized test/ suite) to dist;`, `"Type-checks @altea/altea (framework + its internalized test/ suite);`);
        }, WarningLevel.None);

        const rename = (file: CodeFile): void => {
            if (!file.toString().endsWith("pnpm-lock.yaml") && file.contains(/\btspc\b/))
                file.replace(/\btspc\b/g, "tsc");
        };
        uctx.forEachCodeFile("*.json,*.mjs,*.ts,*.tsx,*.md,*.yaml,*.yml,*.html", rename);
        for (const name of ["Dockerfile", ".dockerignore"])
            uctx.changeCodeFile(name, rename, WarningLevel.None);
    }
}
