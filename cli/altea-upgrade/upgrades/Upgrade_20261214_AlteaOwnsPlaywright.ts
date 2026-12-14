import { UpgradeBase } from "../UpgradeRunner.js";
import type { UpgradeContext } from "../UpgradeContext.js";
import { WarningLevel } from "../CodeFile.js";

// Upgrade_20261201_AlteaOwnsSharedDependencies, for playwright: @altea/altea-playwright pins the version
// its page objects are typed against, and with `nodeLinker: hoisted` the application resolves that same
// copy. An application that re-declared it (`"playwright": "^1.50.0"`) got a SECOND copy nested in its
// own node_modules, and the two `Page` types stop being assignable the moment they drift apart —
// `new BrowserProxy(page)` fails to compile with "Type 'Page' is missing the following properties".
//
// Warning level: an application that never declared it (or removed it already) is fine.

export default class Upgrade_20261214_AlteaOwnsPlaywright extends UpgradeBase {
    get description(): string { return "Remove playwright from the application's package.json: @altea/altea-playwright owns its version"; }

    execute(uctx: UpgradeContext): void {
        uctx.changeCodeFile("eastwind/package.json", file => {
            file.removeNpmPackage("playwright");
        }, WarningLevel.Warning);
    }
}
