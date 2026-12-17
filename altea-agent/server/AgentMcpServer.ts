import type { Request, Response } from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { WebBuilder } from "@altea/altea/server/webApi";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { UserHolder } from "@altea/altea/server/userHolder";
import { HeavyProfiler } from "@altea/altea/server/profiler/heavyProfiler";
import { Serializer } from "@altea/altea/data/serializer";
import type { AgentSymbol } from "../data/SkillCustomization";
import { AgentLogic } from "./AgentLogic";
import { IntroductionSkill } from "./Skills/IntroductionSkill";

// Port of Signum.Agent's `WithSignumSkill(builder, useCase)` (AgentLogic.cs): an agent's skill tree, exposed
// to an EXTERNAL MCP host (Claude, an IDE, another agent) instead of to the built-in chat modal.
//
// altea divergences:
//  - STATELESS: every POST builds its own server and transport and keeps nothing, so the endpoint runs on
//    any instance behind any load balancer. Signum kept per-session activated skills and announced newly
//    unlocked tools with `list_changed`; here OnDemand defers only a skill's instructions, so every allowed tool
//    is listed from the start and there is no session state left to keep.
//  - `initialize` carries the root skill's instructions: the Introduction, the Inline skills in full and a
//    summary of the OnDemand ones, filtered by what the user is allowed.
//  - a tool call runs in `Transaction.forceNew`: an MCP request carries no ambient altea transaction.
//  - an unauthenticated request is refused (Signum leaves the endpoint open), because these tools
//    construct, execute and delete entities.
//  - `IsMCP`, `RunSessionHandler` and `MCPExceptionLoggerProvider` are not ported: no skill reads the
//    first, the second only existed to hold session state, and every throw already reaches the call
//    handler below.
export namespace AgentMcpServer {

    /** Whether an unauthenticated request is refused. Turn off only behind a gateway that authenticates. */
    export let requireAuthentication = true;

    /**
     * Mounts the MCP endpoint. `agent` names which agent's skill tree is exposed: usually a dedicated one
     * whose sub-skills are all OnDemand, so the instructions stay short and each skill's manual is read on demand.
     */
    export function start(ws: WebBuilder, agent: AgentSymbol, path = "/api/mcp"): void {

        const buildServer = async (): Promise<Server> => {
            const root = await AgentLogic.getEffectiveSkillCode(agent);
            const tools = root.getToolEntriesRecursive()
                .filter(e => e.tool.isUITool !== true); // no chat modal on the other side to answer them

            const server = new Server(
                { name: IntroductionSkill.applicationName, version: "1.0.0" },
                { capabilities: { tools: {} }, instructions: root.getInstruction(null) });

            server.setRequestHandler(ListToolsRequestSchema, async () => ({
                tools: tools.map(({ tool, skill }) => ({
                    name: tool.name,
                    description: tool.description ?? "",
                    inputSchema: tool.parameters as { type: "object" },
                    annotations: {
                        ...(tool.readOnly === true ? { readOnlyHint: true } : {}),
                        ...(tool.destructive === true ? { destructiveHint: true } : {}),
                    },
                    _meta: { "altea/skill": skill.name },
                })),
            }));

            server.setRequestHandler(CallToolRequestSchema, async request => {
                const toolName = request.params.name;
                const tool = tools.find(e => e.tool.name === toolName)?.tool;
                if (tool?.invoke == undefined)
                    throw new Error(`Tool '${toolName}' not found`);

                const args = (request.params.arguments ?? {}) as Record<string, unknown>;

                let result: unknown;
                try {
                    using _prof = HeavyProfiler.log("Mcp.Tool", () => toolName);
                    result = await Transaction.forceNew(() => tool.invoke!(args));
                } catch (e) {
                    return {
                        isError: true,
                        content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }],
                    };
                }

                return {
                    content: [{
                        type: "text" as const,
                        text: typeof result === "string" ? result : Serializer.stringify(result ?? null),
                    }],
                };
            });

            return server;
        };

        const handle = async (req: Request, res: Response): Promise<void> => {
            // Mounted straight on Express, so the typed wrapper's gate never sees it; altea's auth middleware
            // is global, so a bearer token has already resolved the user by now.
            if (requireAuthentication && UserHolder.current() == undefined) {
                res.status(401).json({ error: "The MCP endpoint requires an authenticated user (Authorization: Bearer <token>)" });
                return;
            }

            try {
                const server = await buildServer();
                const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
                res.on("close", () => { void transport.close(); void server.close(); });
                await server.connect(transport);
                await transport.handleRequest(req, res, (req as { body?: unknown }).body);
            } catch (e) {
                if (!res.headersSent)
                    res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: e instanceof Error ? e.message : String(e) }, id: null });
            }
        };

        // Mounted straight on Express, not through `ws.post`: MCP owns its JSON-RPC envelope, content
        // negotiation and SSE framing. Without sessions there is no server→client stream and nothing to close.
        ws.app.post(path, (req, res) => { void handle(req as Request, res as Response); });
        const notAllowed = (_req: unknown, res: { status(code: number): { set(h: string, v: string): { end(): void } } }): void => {
            res.status(405).set("Allow", "POST").end();
        };
        ws.app.get(path, notAllowed);
        ws.app.delete(path, notAllowed);
    }
}
