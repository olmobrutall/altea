// postinstall of @altea/altea: copies altea's VS Code snippets into the application's `.vscode/`.
//
// VS Code reads `*.code-snippets` only from the `.vscode/` of the folder it has open, and cannot be pointed
// at altea's. So the files in `altea/.vscode/` are the source and the application's copies are build
// output, rewritten on every `pnpm install` and ignored by git (`.vscode/altea.*.code-snippets`).
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = dirname(fileURLToPath(import.meta.url));
const source = resolve(packageDir, "../.vscode");

function workspaceRoot() {
    for (let dir = packageDir; ; dir = dirname(dir)) {
        if (existsSync(join(dir, "pnpm-workspace.yaml")))
            return dir;
        if (dirname(dir) === dir)
            return null;
    }
}

const root = workspaceRoot();
if (root != null && existsSync(source)) {
    const target = join(root, ".vscode");
    if (resolve(target) !== source) {
        mkdirSync(target, { recursive: true });
        for (const file of readdirSync(source).filter(f => /^altea\..+\.code-snippets$/.test(f)))
            copyFileSync(join(source, file), join(target, file));
    }
}
