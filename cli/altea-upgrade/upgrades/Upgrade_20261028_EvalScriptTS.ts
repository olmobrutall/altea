import { UpgradeBase } from "../UpgradeRunner.js";
import type { UpgradeContext } from "../UpgradeContext.js";

// altea-eval's EvalEmbedded.script became `scriptTS` (the TypeScript altea compiles), beside a new
// `scriptCS` (the C# twin a Signum application sharing the database compiles, mapped in legacy mode only);
// WorkflowScriptEval.customTypes likewise became `customTypesTS` + `customTypesCS`.
//
// `script` is too common a name to rename blindly, so this sweeps only the shapes an application writes
// against an eval: creating one, and naming its column in a query token. Anything else the compiler finds.
// The COLUMN changes too (`…_Script` → `…_ScriptTS`): `terminal sync` asks, answer "rename".

export default class Upgrade_20261028_EvalScriptTS extends UpgradeBase {
    get description(): string { return "EvalEmbedded.script → scriptTS (+ scriptCS), customTypes → customTypesTS"; }

    execute(uctx: UpgradeContext): void {
        uctx.forEachCodeFile("*.ts,*.tsx", file => {
            file.replace(/(\w*Eval\.create\(\{\s*)script:/g, "$1scriptTS:");
            file.replace(/(["'](?:\w+\.)*(?:eval|\w+Eval|condition|action|applicable))\.script(["'])/g, "$1.scriptTS$2");
            file.replace(/\.customTypes\b/g, ".customTypesTS");
        });
    }
}
