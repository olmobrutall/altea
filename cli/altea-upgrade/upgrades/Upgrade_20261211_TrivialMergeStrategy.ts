import { UpgradeBase } from "../UpgradeRunner.js";
import type { UpgradeContext } from "../UpgradeContext.js";
import { WarningLevel } from "../CodeFile.js";

// Signum's trivial merge roles can be an Intersection too, so getOrCreateTrivialMergeRole and
// calculateTrivialMergeName take the MergeStrategy first. Signum also fixed the spelling of
// getResotreDefaultColumnsIcon.

export default class Upgrade_20261211_TrivialMergeStrategy extends UpgradeBase {
    get description(): string { return "getOrCreateTrivialMergeRole(MergeStrategy.Union, …), getRestoreDefaultColumnsIcon"; }

    execute(uctx: UpgradeContext): void {
        uctx.forEachCodeFile("*.ts,*.tsx", file => {
            file.replace(/\bgetResotreDefaultColumnsIcon\b/g, "getRestoreDefaultColumnsIcon");

            const call = /\b(getOrCreateTrivialMergeRole|calculateTrivialMergeName)\((?!\s*MergeStrategy\.)/g;
            if (!file.contains(call))
                return;

            file.replace(call, "$1(MergeStrategy.Union, ");
            if (!file.contains(/\bMergeStrategy\b[^\n]*\bfrom\b/)) {
                file.warningLevel = WarningLevel.Warning;
                file.warning("import MergeStrategy from @altea/altea-auth/data/Role");
            }
        });
    }
}
