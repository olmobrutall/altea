import { UpgradeBase } from "../UpgradeRunner.js";
import type { UpgradeContext } from "../UpgradeContext.js";
import { WarningLevel, type CodeFile } from "../CodeFile.js";

// Two things about starting the development stack.
//
// 1. vite refuses `local` as a mode name (it is the postfix of its own `.env.local` files), so
//    `stack local` and the debug launch both died with "local cannot be used as a mode name" since
//    Upgrade_20261214_ViteModeIsEnvironment. scripts/withEnv.mjs now passes `--mode <environment>` for
//    every environment except `local`, where vite reads `.env.local` in any mode anyway. It also gets a
//    `client` target — `pnpm --filter <app> client <environment>` — which starts vite alone with the
//    ports and the mode of that environment.
//
// 2. "<app> full stack" was a compound of two launch configurations, and VS Code asks for an input once
//    per configuration, so the environment was asked for twice. It is ONE configuration now: the `stack`
//    script under the debugger, which attaches to the node processes the script starts. The script frees
//    the ports and runs the type check itself, so the configuration has no preLaunchTask.
//
// Warning level: an application may have reshaped either file.

export default class Upgrade_20261225_FullStackLaunch extends UpgradeBase {
    get description(): string { return "vite accepts the environment 'local' again; the full-stack launch asks for the environment once"; }

    execute(uctx: UpgradeContext): void {
        const app = (text: string): string => uctx.replaceApplicationName(text);
        const block = (file: CodeFile, from: string, to: string): void => file.replaceBlock(app(from), app(to));

        uctx.changeCodeFile("eastwind/scripts/withEnv.mjs", file => {
            if (file.contains("function viteCommand"))
                return;

            block(file, `    },//test-targets
};
`, `    },//test-targets
    client: {
        describe: "the vite dev server alone, in the mode of the environment",
        build: false,
        run: async () => {
            passPortsOn();
            await shell(viteCommand());
        },
    },
};
`);
            block(file, `    const { apiPort, clientPort, clientUrl } = devPorts(process.env, envFile);
    process.env["PORT"] = String(apiPort);
    process.env["CLIENT_PORT"] = String(clientPort);
`, `    const { apiPort, clientUrl } = passPortsOn();
`);
            block(file, `"pnpm run dev:client --mode \${env}"\`);
}
`, `"\${viteCommand()}"\`);
}

function passPortsOn() {
    const ports = devPorts(process.env, envFile);
    process.env["PORT"] = String(ports.apiPort);
    process.env["CLIENT_PORT"] = String(ports.clientPort);
    return ports;
}

/**
 * vite in the MODE of the environment, so it reads \`.env.<environment>\` for its VITE_ variables. Except
 * for \`local\`: vite refuses that as a mode name (it is the postfix of its own \`.env.local\`), and reads
 * \`.env.local\` in every mode anyway.
 */
function viteCommand() {
    return "pnpm run dev:client" + (env === "local" ? "" : \` --mode \${env}\`);
}
`);
        }, WarningLevel.Warning);

        uctx.changeCodeFile("eastwind/package.json", file => {
            if (file.contains(`"client": "node scripts/withEnv.mjs client"`))
                return;
            file.replaceWith(/^([ \t]*)("dev:client": "[^"]*",)(\r?\n)/m,
                (_m, indent, script, newline) => `${indent}${script}${newline}${indent}"client": "node scripts/withEnv.mjs client",${newline}`);
        }, WarningLevel.Warning);

        uctx.changeCodeFile(".vscode/launch.json", file => {
            if (file.contains(`"stack",`))
                return;

            // The client configuration: started through the script instead of `pnpm run dev:client --mode`.
            // Its leading comment is rewritten up to the paragraph that explains the preLaunchTask.
            file.warningLevel = WarningLevel.None;
            file.replaceWith(/(\(vite\.client\.config\.ts\))\. Both ports come from[\s\S]*?(\r?\n)([ \t]*)\/\/ Nothing here is debugged — pnpm and vite run/,
                (_m, config, newline, indent) => app(`${config}, started through scripts/withEnv.mjs so it gets the ports and the${newline}`
                    + `${indent}// vite mode of the environment picked, exactly as \`pnpm --filter eastwind client <env>\` does.${newline}`
                    + `${indent}//${newline}`
                    + `${indent}// Nothing here is debugged — node and vite run`));
            file.warningLevel = WarningLevel.Warning;

            file.replaceWith(/^([ \t]*)"runtimeExecutable": "pnpm",(\r?\n)[ \t]*"runtimeArgs": \[\r?\n[ \t]*"run",\r?\n[ \t]*"dev:client",\r?\n(?:[ \t]*"--mode",\r?\n)?([ \t]*"\$\{input:\w+\}"\r?\n)?[ \t]*\],/m,
                (_m, indent, newline, input) => app(`${indent}"program": "\${workspaceFolder}/eastwind/scripts/withEnv.mjs",${newline}`
                    + `${indent}"args": [${newline}`
                    + `${indent}    "client"${input == undefined ? "" : "," + newline + input.replace(/\r?\n$/, "")}${newline}`
                    + `${indent}],`));

            // The environment input the API host configuration already uses.
            const input = /--env-file=\.env\.\$\{input:(?!alteaTestEnv\})(\w+)\}/.exec(file.content)?.[1];
            const client = /^([ \t]*)\{(\r?\n)(?:[ \t]*\/\/[^\n]*\n)*[ \t]*"type": "node",\r?\n[ \t]*"request": "launch",\r?\n[ \t]*"name": "[^"]* client \(vite dev\)",[\s\S]*?\r?\n\1\}/m.exec(file.content);
            if (input == null || client == null) {
                file.warning("no client (vite dev) configuration, or no --env-file=.env.${input:…}, to place the full-stack configuration after");
                return;
            }

            const [whole, indent, newline] = client;
            const lines = [
                `{`,
                `    // \`pnpm --filter eastwind stack <env>\` under the DEBUGGER: ONE process tree, so the`,
                `    // environment is asked for once. The script frees both ports, runs the type check, and`,
                `    // starts its three processes — the type watcher, the API host and vite. The debugger`,
                `    // attaches to the node processes it spawns, so a breakpoint in the API binds; stopping the`,
                `    // session stops all of them. Opens on http://localhost:5173.`,
                `    //`,
                `    // Over the sources you just edited — restart the session to pick up an edit in the API.`,
                `    // \`pnpm --filter eastwind bundle\` still produces the deployable single-file bundle, and the`,
                `    // "bundle eastwind" task still runs that.`,
                `    "type": "node",`,
                `    "request": "launch",`,
                `    "name": "eastwind full stack",`,
                `    "cwd": "\${workspaceFolder}/eastwind",`,
                `    "program": "\${workspaceFolder}/eastwind/scripts/withEnv.mjs",`,
                `    "args": [`,
                `        "stack",`,
                `        "\${input:${input}}"`,
                `    ],`,
                `    "autoAttachChildProcesses": true,`,
                `    "sourceMaps": true,`,
                `    "resolveSourceMapLocations": [`,
                `        "\${workspaceFolder}/**",`,
                `        "!**/node_modules/**"`,
                `    ],`,
                `    "console": "integratedTerminal",`,
                `    "skipFiles": [`,
                `        "<node_internals>/**",`,
                `        "**/node_modules/pg/lib/native/**"`,
                `    ]`,
                `}`,
            ];
            file.content = file.content.replace(whole, () => whole + "," + newline + app(lines.map(line => indent + line).join(newline)));

            // The compound, with the comment above it, goes: from the `],` that closes "inputs" to the
            // closing brace of the file.
            file.replaceWith(/\],(\r?\n)(?:[ \t]*\/\/[^\n]*\n)*[ \t]*"compounds": \[[\s\S]*?\r?\n[ \t]*\](\r?\n\}\s*)$/,
                (_m, newline2, end) => `]${end.replace(/^\r?\n/, newline2)}`);
        }, WarningLevel.Warning);

        uctx.changeCodeFile(".vscode/tasks.json", file => {
            block(file, `preLaunchTask for the full-stack compound.`, `Run by the stack script itself; here for a session that was stopped hard.`);
        }, WarningLevel.None);
    }
}
