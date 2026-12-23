import { UpgradeBase } from "../UpgradeRunner.ts";
import type { UpgradeContext } from "../UpgradeContext.ts";

// Operations.addSettings is the registry behind EntityClientBuilder's withEntityOperation /
// withConstructFromOperation / withConstructorOperation / withContextualOperation, and is named for that
// now. This only keeps a direct call compiling; moving it to `cb.configure(T).with…Operation(…)` is by hand,
// because the method and `T` depend on the operation's kind and on the type it produces.

export default class Upgrade_20261228_OperationsRegisterSettings extends UpgradeBase {
    get description(): string { return "Operations.addSettings → Operations.registerSettings"; }

    execute(uctx: UpgradeContext): void {
        uctx.forEachCodeFile("*.ts,*.tsx", file => {
            file.replace(/\bOperations\.addSettings\(/g, "Operations.registerSettings(");
        });
    }
}
