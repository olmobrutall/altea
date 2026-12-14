import { UpgradeBase } from "../UpgradeRunner.js";
import type { UpgradeContext } from "../UpgradeContext.js";

// Signum renamed UserState.AutoDeactivate to Dormant and its operation to MakeDormant: the state also holds
// users created without a login yet, not only the ones a directory sync switched off. The database follows
// with `terminal sync`, which renames the enum row and the operation symbol.

export default class Upgrade_20261210_UserStateDormant extends UpgradeBase {
    get description(): string { return "UserState.AutoDeactivate → Dormant, UserOperation.AutoDeactivate → MakeDormant"; }

    execute(uctx: UpgradeContext): void {
        uctx.forEachCodeFile("*.ts,*.tsx", file => {
            file.replace(/\bUserState\.AutoDeactivate\b/g, "UserState.Dormant");
            file.replace(/\bUserOperation\.AutoDeactivate\b/g, "UserOperation.MakeDormant");
            file.replace(/"AutoDeactivate"/g, `"Dormant"`);
        });
    }
}
