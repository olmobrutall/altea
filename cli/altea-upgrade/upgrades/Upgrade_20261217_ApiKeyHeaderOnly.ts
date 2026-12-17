import { UpgradeBase } from "../UpgradeRunner.js";
import type { UpgradeContext } from "../UpgradeContext.js";
import { WarningLevel } from "../CodeFile.js";

// altea-rest accepts an API key only in the X-ApiKey header: a request carrying `?apiKey=` is refused, and
// RestApiKeyClient.registerAuthenticator (the address-bar login) is gone. The application drops that call,
// keeps its Modules.xml span anchored on a new comment, and stops building `/api/mcp?apiKey=` links: the MCP
// endpoint is OAuth only.

const anchor = "// REST API keys: the editor only.";
const newComment = anchor + " A key is accepted in the X-ApiKey header, never in the URL.";

const oldMcpLink = `        import("@altea/altea-rest/client/RestApiKeyClient")
            .then(file => file.RestApiKeyClient.API.getCurrentRestApiKey())
            .then(key => {
                const mcpUrl = window.location.origin + AppContext.toAbsoluteUrl("/api/mcp?apiKey=" + (key || ""));
                return MessageModal.show({`;
const newMcpLink = `        // No key in the URL: the MCP host logs in through OAuth (the endpoint's 401 tells it how).
        const mcpUrl = window.location.origin + AppContext.toAbsoluteUrl("/api/mcp");
        void MessageModal.show({`;
const oldMcpEnd = `                });
            });
    } //MCP`;
const newMcpEnd = `                });
    } //MCP`;

export default class Upgrade_20261217_ApiKeyHeaderOnly extends UpgradeBase {
    get description(): string { return "API keys only in the X-ApiKey header: drop registerAuthenticator and ?apiKey= MCP links"; }

    execute(uctx: UpgradeContext): void {
        uctx.forEachCodeFile("*.ts,*.tsx", file => {
            if (file.contains("RestApiKeyClient.registerAuthenticator();")) {
                file.processLines(lines => {
                    const i = lines.findIndex(l => l.trim().startsWith("RestApiKeyClient.registerAuthenticator();"));
                    const marker = /\/\/\w+\s*$/.exec(lines[i]!)?.[0];
                    lines.splice(i, 1);
                    if (marker != undefined && lines[i - 1]?.trim().startsWith("RestApiKeyClient.start("))
                        lines[i - 1] = lines[i - 1]!.trimEnd() + marker;

                    const first = lines.findIndex(l => l.trim().startsWith("// `registerAuthenticator` is what lets"));
                    if (first >= 0) {
                        const indent = /^\s*/.exec(lines[first]!)![0];
                        const count = lines[first + 1]?.trim().startsWith("// because a host may want the key ENTITY") ? 2 : 1;
                        lines.splice(first, count, indent + newComment);
                    }
                    return true;
                });
            }

            const nl = file.content.includes("\r\n") ? "\r\n" : "\n";
            const eol = (s: string): string => s.replace(/\n/g, nl);
            if (file.contains(eol(oldMcpLink)) && file.contains(eol(oldMcpEnd))) {
                file.replace(eol(oldMcpLink), eol(newMcpLink));
                file.replace(eol(oldMcpEnd), eol(newMcpEnd));
            }

            if (file.contains(/[?&]apiKey=/)) {
                file.warningLevel = WarningLevel.Warning;
                file.warning("still builds a URL with ?apiKey=, which is now refused: send the key in the X-ApiKey header (or, for MCP, nothing)");
            }
        });

        uctx.changeCodeFile("Modules.xml", file => {
            file.replace(
                /From="\/\/ `registerAuthenticator` is what lets `\?apiKey=…`" To="RestApiKeyClient\.registerAuthenticator\(\);\/\/Rest"/g,
                `From="${anchor}" To="RestApiKeyClient.start(cb);//Rest"`);
        }, WarningLevel.Warning);
    }
}
