import { UpgradeBase } from "../UpgradeRunner.js";
import type { UpgradeContext } from "../UpgradeContext.js";

// altea-auth's ADAuthorizer.updateUserInternal became async (an override may query and save, as Signum's
// synchronous one did). An application's override must return a Promise and await its base call.

export default class Upgrade_20261029_AsyncUpdateUserInternal extends UpgradeBase {
    get description(): string { return "ADAuthorizer.updateUserInternal is async"; }

    execute(uctx: UpgradeContext): void {
        uctx.forEachCodeFile("*.ts", file => {
            file.replace(/(\n\s*)(?:override\s+)?updateUserInternal\(([^)]*)\):\s*void\s*\{/g,
                "$1override async updateUserInternal($2): Promise<void> {");
            file.replace(/(?<!await\s)super\.updateUserInternal\(/g, "await super.updateUserInternal(");
        });
    }
}
