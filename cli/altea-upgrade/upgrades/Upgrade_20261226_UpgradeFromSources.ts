import { UpgradeBase } from "../UpgradeRunner.ts";
import type { UpgradeContext } from "../UpgradeContext.ts";
import { WarningLevel } from "../CodeFile.ts";

// altea-upgrade has no build output any more: node runs `main.ts` and the steps in `upgrades/` as they are.
// A step that was deleted, or that belongs to another branch, used to stay behind in `dist` and be offered.
//
// The launch configuration names the source. Its preLaunchTask stays: `tsc -b` there type-checks the steps
// and builds altea-cli-utils, which is still imported from its `dist`.

export default class Upgrade_20261226_UpgradeFromSources extends UpgradeBase {
    get description(): string { return "altea-upgrade runs from its TypeScript sources: the launch configuration names main.ts"; }

    execute(uctx: UpgradeContext): void {
        uctx.changeCodeFile(".vscode/launch.json", file => {
            if (!file.contains("altea/cli/altea-upgrade/dist/main.js"))
                return;

            file.replaceWith(/^([ \t]*)"program": "\$\{workspaceFolder\}\/altea\/cli\/altea-upgrade\/dist\/main\.js",(\r?\n)(?:[ \t]*"outFiles": \[\r?\n[^\]]*\],\r?\n)?/m,
                (_m, indent, newline) => `${indent}"program": "\${workspaceFolder}/altea/cli/altea-upgrade/main.ts",${newline}`);

            file.warningLevel = WarningLevel.None;
            file.replaceBlock(`Unlike altea-clone / altea-simplify it has no committed bin/ bundle,
            // so it runs from its tsc output, built by the preLaunchTask.`, `Node runs its TypeScript as it is; the preLaunchTask type-checks the steps
            // and builds altea-cli-utils, the one package it imports.`);
        }, WarningLevel.Warning);

        uctx.changeCodeFile(".vscode/tasks.json", file => {
            file.replaceBlock(`// altea-upgrade has no committed bin/ bundle (unlike altea-clone / altea-simplify): it runs from
			// its tsc output. preLaunchTask for the "altea-upgrade" launch configuration.`, `// altea-upgrade runs from its sources; this type-checks them and builds altea-cli-utils, which
			// it imports from dist. preLaunchTask for the "altea-upgrade" launch configuration.`);
            file.replace(`"detail": "Compiles the altea-upgrade CLI (and altea-cli-utils) to dist."`, `"detail": "Type-checks the altea-upgrade steps and builds altea-cli-utils."`);
        }, WarningLevel.None);
    }
}
