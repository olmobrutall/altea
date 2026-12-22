import { UpgradeBase } from "../UpgradeRunner.ts";
import type { UpgradeContext } from "../UpgradeContext.ts";
import { WarningLevel } from "../CodeFile.ts";

// "<app> client (vite dev)" is a launch configuration only so the "<app> full stack" compound can own vite
// (stopping a compound stops every process in it). Started alone it is rarely what anyone wants, so it
// leaves the debug dropdown — `presentation.hidden` hides an entry there while compounds still run it.
//
// Matched by its NAME's shape, not the application's name: the entry is "eastwind client (vite dev)" in
// the demo and whatever the application was renamed to elsewhere. Warning level: an application may have
// removed or renamed the entry, and one that already hides it is left alone.

export default class Upgrade_20261214_HideViteClientLaunch extends UpgradeBase {
    get description(): string { return "Hide the vite client launch configuration from the debug dropdown; the full-stack compound still runs it"; }

    execute(uctx: UpgradeContext): void {
        uctx.changeCodeFile(".vscode/launch.json", file => {
            if (file.contains(/client \(vite dev\)"\s*,\s*\r?\n\s*"presentation"/))
                return;
            // The new line takes the indentation and the newline of the "name" line it follows.
            file.replaceWith(/^([ \t]*)("name"\s*:\s*"[^"]* client \(vite dev\)",)(\r?\n)/m,
                (_m, indent, name, newline) => `${indent}${name}${newline}${indent}"presentation": { "hidden": true },${newline}`);
        }, WarningLevel.Warning);
    }
}
