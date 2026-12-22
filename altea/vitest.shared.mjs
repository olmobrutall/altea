// The ONE vitest setup for the whole workspace. Every package's vitest.config.ts is a call to this;
// nothing about the mechanism is duplicated per package, so a new package with tests is two lines.
//
// The suites run from the SOURCES. Vite transforms TypeScript with esbuild, which knows nothing about quoted
// lambdas, so alteaSource() (vite.source.mjs) runs the quote rewrite on each file first: a per-file text
// transform that needs no type information. Nothing has to be compiled before a run.
//
// A module must also have exactly ONE identity. Library code is reachable two ways — `../../server/foo`
// from a test, and `@altea/x/server/foo` from everywhere else — and if those resolve to different ids the
// module evaluates twice. Two copies means two registries, and a type registered through one is invisible
// to the other ("No query registered for RecentAlbumModel"). alteaSource() redirects what the package
// exports name, `dist/**.js`, to the .ts it is compiled from, so both ways end at the source.
//
// Library code keeps the `import.meta.url` of the file it is emitted to, as in every other host: packages
// find their resources by counting folders from there. A suite sees its own source URL.
import { defineConfig } from "vitest/config";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { alteaSource } from "./vite.source.mjs";

/**
 * @param packageUrl  the caller's `import.meta.url` — how each package locates itself.
 * @param options
 *   testDir  where the suites live, relative to the package    (default "test")
 *   outDir   tsconfig's outDir, which the package exports name (default "dist")
 *   envFile  loaded into the workers if present                (default ".env.postgres";
 *            `--mode sqlserver` switches to `.env.sqlserver`, and so on for any mode)
 *   compiled whether the suites need the quote rewrite (default true). The one package where this is
 *            false is quote-transformer-test, whose suites INVOKE the transformer programmatically
 *            rather than being subject to it — so there is nothing to stamp.
 *   test     merged over the `test` block, for anything a package needs to differ on
 */
export function alteaVitestConfig(packageUrl, options = {}) {
    const pkgRoot = fileURLToPath(new URL(".", packageUrl));
    const { testDir = "test", outDir = "dist", envFile, compiled = true, test = {} } = options;

    const testRoot = path.resolve(pkgRoot, testDir).replaceAll("\\", "/") + "/";

    return defineConfig(({ mode }) => {
        // One file at a time, because a package's suites share ONE database. It is also what makes the
        // destructive schema suite safe: sequentially, the gap between its drop and its reload falls
        // BETWEEN files rather than in the middle of ~95 others reading the same tables.
        const fileParallelism = test.fileParallelism ?? false;

        return {
            plugins: compiled ? alteaSource({ outDir, pinImportMetaUrl: file => !file.startsWith(testRoot) }) : [],
            test: {
                include: [`${testDir}/**/*.test.ts`],
                // Reaches the worker processes, which is where the suites read their connection variable.
                // `--mode <name>` picks the file, so a dialect switch is `vitest run --mode sqlserver`.
                env: {
                    // "test" is vitest's own default mode, i.e. nobody named one — so the package's
                    // default applies. Any other mode names the file directly, which is what makes
                    // `vitest run --mode sqlserver` (or `--mode dev`) the dialect/environment switch.
                    //
                    // Only when NOBODY has already chosen an environment — see envAlreadyChosen. A caller
                    // that loaded one (scripts/withEnv.mjs) owns the whole environment, not just the keys
                    // its file happens to define: layering another file underneath lets a value LEAK from
                    // one environment into another. `gen:environment live` did exactly that, picking up
                    // EASTWIND_DISPOSABLE_DB=true out of .env.local and defeating the guard that exists to
                    // stop production being dropped.
                    //
                    // asDefaults on top of that, because vitest MERGES `test.env` over the worker's
                    // process.env: a file read here fills gaps, it never overrides.
                    ...(envAlreadyChosen() ? {} : asDefaults(readEnv(path.resolve(pkgRoot, mode === "test" ? (envFile ?? ".env.postgres") : `.env.${mode}`)))),
                    // Only a sequential run may destroy the database — see test/destructive.env.
                    ...(fileParallelism || envAlreadyChosen() ? {} : asDefaults(readEnv(path.resolve(pkgRoot, testDir, "destructive.env")))),
                },
                fileParallelism,
                testTimeout: 30_000,
                hookTimeout: 60_000,
                ...test,
            },
        };
    });
}

/**
 * Whether a caller has already loaded an environment into this process (scripts/withEnv.mjs does, before
 * spawning vitest). When one has, it owns the environment WHOLE: no file read here may contribute, or a
 * value defined for one environment silently applies to another.
 */
function envAlreadyChosen() {
    return (process.env["ALTEA_ENV_LOADED"] ?? "") !== "";
}

/**
 * Drop the keys the surrounding process already defines, so what is left only fills gaps.
 *
 * `test.env` is merged OVER process.env in the worker, which makes anything read from a file an override
 * unless it is filtered like this — and an override is exactly wrong here: a caller who named an
 * environment (scripts/withEnv.mjs loads it into the process) has already decided.
 */
function asDefaults(values) {
    return Object.fromEntries(Object.entries(values).filter(([k]) => process.env[k] == null || process.env[k] === ""));
}

/** Optional by design: a package with no such file simply contributes nothing. */
function readEnv(file) {
    if (!existsSync(file))
        return {};
    return Object.fromEntries(readFileSync(file, "utf8")
        .split(/\r?\n/)
        .filter(l => l.trim() !== "" && !l.trim().startsWith("#") && l.includes("="))
        .map(l => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
}
