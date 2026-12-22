import { UpgradeBase } from "../UpgradeRunner.ts";
import type { UpgradeContext } from "../UpgradeContext.ts";
import { WarningLevel } from "../CodeFile.ts";

// The vite dev server now runs in the MODE of the environment the stack was started with, so it reads
// `.env.<environment>` as well as `.env.local`. Before, only the API host got the chosen file (through
// `--env-file`) and vite read its own defaults alone — so a `VITE_` flag such as VITE_PASSWORD_IS_USERNAME
// came from `.env.local` whatever environment was picked. vite still hands the browser only `VITE_`
// variables; `import.meta.env.DEV` stays true in any mode of the dev server.
//
//  - scripts/withEnv.mjs, `stack <environment>`: `pnpm run dev:client --mode <environment>`.
//  - .vscode/launch.json, "<app> client (vite dev)": `--mode ${input:<app>Env}`, the input the API host
//    configuration already uses. In the full-stack compound VS Code may ask for it once per configuration.
//
// Warning level: an application may have reshaped either file; one that already passes --mode is left alone.

export default class Upgrade_20261214_ViteModeIsEnvironment extends UpgradeBase {
    get description(): string { return "Run the vite dev server with --mode <environment>, so VITE_ variables come from .env.<environment>"; }

    execute(uctx: UpgradeContext): void {
        uctx.changeCodeFile("eastwind/scripts/withEnv.mjs", file => {
            if (file.contains("dev:client --mode"))
                return;
            file.replace(`"pnpm run dev:client"\``, `"pnpm run dev:client --mode \${env}"\``);
        }, WarningLevel.Warning);

        uctx.changeCodeFile(".vscode/launch.json", file => {
            if (file.contains(/"dev:client"\s*,\s*\r?\n\s*"--mode"/))
                return;

            // The application's environment input, as the API host configuration names it (not alteaTestEnv,
            // which picks the framework suite's dialect).
            const input = /--env-file=\.env\.\$\{input:(?!alteaTestEnv\})(\w+)\}/.exec(file.content)?.[1];
            if (input == null) {
                file.warning("no --env-file=.env.${input:…} in launch.json to take the environment input from");
                return;
            }

            file.replaceWith(/^([ \t]*)"dev:client"(\r?\n)/m,
                (_m, indent, newline) => `${indent}"dev:client",${newline}${indent}"--mode",${newline}${indent}"\${input:${input}}"${newline}`);
        }, WarningLevel.Warning);
    }
}
