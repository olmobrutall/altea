import { UpgradeBase } from "../UpgradeRunner.ts";
import type { UpgradeContext } from "../UpgradeContext.ts";
import { WarningLevel } from "../CodeFile.ts";

// altea ships VS Code snippets in `altea/.vscode/`. `pnpm install` copies them into the application's
// `.vscode/` (the postinstall of @altea/altea), since VS Code reads snippets only from the folder it has
// open. The copies are build output, so the application ignores them.

export default class Upgrade_20261228_AlteaSnippets extends UpgradeBase {
    get description(): string { return "altea's VS Code snippets are copied into .vscode/ on install: ignore the copies"; }

    execute(uctx: UpgradeContext): void {
        uctx.changeCodeFile(".gitignore", file => {
            if (file.contains(".vscode/altea.*.code-snippets"))
                return;

            file.insertAfterFirstLine(line => line.trim() === "*.tsbuildinfo", [
                "",
                "# altea's VS Code snippets, copied from altea/.vscode by `pnpm install` (altea/altea/installSnippets.mjs).",
                ".vscode/altea.*.code-snippets",
            ].join("\n"));
        }, WarningLevel.Warning);
    }
}
