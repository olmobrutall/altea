import { UpgradeBase } from "../UpgradeRunner.js";
import type { UpgradeContext } from "../UpgradeContext.js";
import { WarningLevel } from "../CodeFile.js";

// @altea/altea is now the ONE place the shared runtime packages are declared. With `nodeLinker: hoisted`
// they resolve from the application too, so the application no longer re-declares them — a second copy
// of each version that silently drifted. react-dom and @types/react-dom, which only the application used
// to declare, moved into @altea/altea as well, so this upgrade needs the altea checkout that has them.
//
// Warning level: an application that never declared one of these (or removed it already) is fine.

const dependencies = [
    "react",
    "react-dom",
    "react-router",
    "react-widgets-up",
    "bootstrap",
    "chalk",
    "quote-transformer",
    "@fortawesome/fontawesome-svg-core",
    "@fortawesome/free-brands-svg-icons",
    "@fortawesome/free-regular-svg-icons",
    "@fortawesome/free-solid-svg-icons",
    "@fortawesome/react-fontawesome",
];

const devDependencies = [
    "@types/react",
    "@types/react-dom",
];

export default class Upgrade_20261201_AlteaOwnsSharedDependencies extends UpgradeBase {
    get description(): string { return "Remove dependencies @altea/altea already declares from the application's package.json"; }

    execute(uctx: UpgradeContext): void {
        uctx.changeCodeFile("eastwind/package.json", file => {
            for (const name of [...dependencies, ...devDependencies])
                file.removeNpmPackage(name);
        }, WarningLevel.Warning);
    }
}
