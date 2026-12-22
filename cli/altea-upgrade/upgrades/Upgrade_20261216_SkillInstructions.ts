import { UpgradeBase } from "../UpgradeRunner.ts";
import type { UpgradeContext } from "../UpgradeContext.ts";

// altea-agent's SkillActivation (Eager / Lazy) became SkillInstructions (Inline / OnDemand), and the sub-skill
// row's `activation` became `instructions`: a sub-skill's tools are now always listed, and the flag only
// decides whether its instructions are in the system prompt or read through `Describe`. The database
// follows with `terminal sync`, which asks to rename the enum table, its rows and the column.

export default class Upgrade_20261216_SkillInstructions extends UpgradeBase {
    get description(): string { return "SkillActivation.Eager / Lazy → SkillInstructions.Inline / OnDemand"; }

    execute(uctx: UpgradeContext): void {
        uctx.forEachCodeFile("*.ts,*.tsx", file => {
            file.replace(/\bSkillActivation\.Eager\b/g, "SkillInstructions.Inline");
            file.replace(/\bSkillActivation\.Lazy\b/g, "SkillInstructions.OnDemand");
            file.replace(/\bSkillActivation\b/g, "SkillInstructions");

            if (file.contains(/\b(getEagerSkillsRecursive|describeToolName|ListSkillNames)\b/))
                file.warning("getEagerSkillsRecursive / describeToolName / ListSkillNames are gone: every allowed tool is listed (getToolsRecursive), and Describe only returns instructions");
        });
    }
}
