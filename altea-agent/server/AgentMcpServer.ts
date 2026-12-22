import type { Request, Response } from "express";
import { Readable } from "node:stream";
import { McpServer, createMcpHandler, fromJsonSchema, type CacheHint, type JsonSchemaType, type McpHttpHandler } from "@modelcontextprotocol/server";
import { SkillsExtension, memorySkillFiles } from "@modelcontextprotocol/server/ext/skills";
import type { WebBuilder } from "@altea/altea/server/webApi";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { UserHolder } from "@altea/altea/server/userHolder";
import { HeavyProfiler } from "@altea/altea/server/profiler/heavyProfiler";
import { Serializer } from "@altea/altea/data/serializer";
import type { PermissionSymbol } from "@altea/altea/data/permissionSymbol";
import { PermissionLogic } from "@altea/altea/server/permissionLogic";
import { registerBearerChallenge } from "@altea/altea/server/filters/exceptionFilter";
import { AuthTokenServer } from "@altea/altea-auth/server/AuthTokenServer";
import { ProtectedResources } from "@altea/altea-auth/server/ProtectedResources";
import type { AgentSymbol } from "../data/SkillCustomization";
import { AgentLogic } from "./AgentLogic";
import { stripSkillSuffix, type SkillCode } from "./SkillCode";
import { IntroductionSkill } from "./Skills/IntroductionSkill";

// Port of Signum.Agent's `WithSignumSkill(builder, useCase)` (AgentLogic.cs): an agent's skill tree, exposed
// to an EXTERNAL MCP host (Claude, an IDE, another agent) instead of to the built-in chat modal.
//
// altea divergences:
//  - MCP 2026-07-28, STATELESS: `createMcpHandler` builds one server per request from the factory below and
//    keeps nothing, so the endpoint runs on any instance behind any load balancer. 2025-era clients are
//    served on the same path by the SDK's stateless legacy fallback. Signum kept per-session activated
//    skills and announced unlocked tools with `list_changed`; here OnDemand defers only a skill's
//    instructions, so every allowed tool is listed from the start and there is no session state left.
//  - `server/discover` (and `initialize`) carry the root skill's instructions: the Introduction, the Inline
//    skills in full and a summary of the OnDemand ones, filtered by what the user is allowed.
//  - every allowed sub-skill is also published through the Skills extension (SEP-2640) as
//    `skill://<name>/SKILL.md`, for hosts that load skills natively. `Describe` stays for every other host.
//  - a tool call runs in `Transaction.forceNew`: an MCP request carries no ambient altea transaction.
//  - an unauthenticated request is refused (Signum leaves the endpoint open), because these tools
//    construct, execute and delete entities. The 401 carries an RFC 6750 challenge pointing at this
//    endpoint's RFC 9728 metadata, which names the OAuth server — altea-auth-app-grants by default — so a
//    host logs in by itself. A missing `permission` is a plain 403: logging in again cannot fix it.
//  - the endpoint is a protected resource (RFC 8707): it accepts only a token issued FOR it (the `Audience`
//    claim), never a browser session's, an API key's or another App's, so no token is passed through; and
//    altea-auth keeps such a token from being used anywhere else.
//  - `IsMCP`, `RunSessionHandler` and `MCPExceptionLoggerProvider` are not ported: no skill reads the
//    first, the second only held session state, and every throw already reaches the tool callback below.
export namespace AgentMcpServer {

    /** Whether an unauthenticated request is refused. Turn off only behind a gateway that authenticates. */
    export let requireAuthentication = true;

    /** How long a host may cache what depends only on the user: the description, the tools, the skills. */
    export let cacheHint: CacheHint = { ttlMs: 5 * 60 * 1000, cacheScope: "private" };

    export interface Options {
        /** Default `/api/mcp`. */
        path?: string;
        /** Required of the user; without it every request is a 403. */
        permission?: PermissionSymbol;
        /**
         * The OAuth servers that issue tokens for this endpoint, by issuer. Default: this origin, where
         * altea-auth-app-grants answers — its issuer is built from the request the same way.
         */
        authorizationServers?: (origin: string) => string[];
        /** What a host should request. Default `mcp offline_access`: this resource, and a refresh token. */
        scopes?: string[];
        /** The consent page's name for it. Default `<applicationName> MCP`. */
        niceName?: () => string;
        /**
         * Also accept a token not bound to this endpoint, for a host that never sends `resource` (MCP 2025-03-26 and
         * earlier). Off: such a token is any token of the user — a browser session's, an API key's.
         */
        acceptUnboundTokens?: boolean;
    }

    /**
     * Mounts the MCP endpoint. `agent` names which agent's skill tree is exposed: usually a dedicated one
     * whose sub-skills are all OnDemand, so the instructions stay short and each manual is read on demand.
     */
    export function start(ws: WebBuilder, agent: AgentSymbol, options: Options = {}): void {
        const path = options.path ?? "/api/mcp";
        const scopes = options.scopes ?? ["mcp", "offline_access"];
        const authorizationServers = options.authorizationServers ?? (origin => [origin]);
        const metadataPath = `/.well-known/oauth-protected-resource${path}`;

        // Behind a TLS-terminating proxy, Express needs `trust proxy` for `req.protocol` to say https.
        const origin = (req: Request): string => `${req.protocol}://${req.get("host")}`;
        const challenge = (req: Request, error?: string): string =>
            (error != undefined ? `Bearer error="${error}", ` : "Bearer ")
            + `resource_metadata="${origin(req)}${metadataPath}"` + (scopes.length > 0 ? `, scope="${scopes.join(" ")}"` : "");

        ProtectedResources.register({
            path,
            scopes: scopes.filter(s => s !== "offline_access"),
            niceName: options.niceName ?? (() => `${IntroductionSkill.applicationName} MCP`),
        });

        if (requireAuthentication)
            registerBearerChallenge(path, req => challenge(req, "invalid_token"));

        ws.app.get(metadataPath, (req, res) => {
            const o = origin(req as Request);
            res.json({
                resource: o + path,
                authorization_servers: authorizationServers(o),
                scopes_supported: scopes,
                bearer_methods_supported: ["header"],
                resource_name: IntroductionSkill.applicationName,
            });
        });

        // Any other resource has no metadata. Without this an application whose fallback serves the SPA answers its page with
        // 200, and a host configured with a wrong address goes on to log in for a resource that does not exist.
        ws.app.get("/.well-known/oauth-protected-resource{/*other}", (req, res, next) => {
            if (ProtectedResources.get(req.path.slice("/.well-known/oauth-protected-resource".length)) != undefined)
                return next();
            res.status(404).end();
        });

        const handler = createMcpHandler(async () => buildServer(await AgentLogic.getEffectiveSkillCode(agent)), {
            legacy: "stateless",
            onerror: e => console.error("MCP:", e),
        });

        const handle = async (req: Request, res: Response): Promise<void> => {
            // Mounted straight on Express, so the typed wrapper's gate never sees it; altea's auth middleware
            // is global, so a bearer token has already resolved the user by now.
            const user = UserHolder.current();
            if (requireAuthentication && user == undefined) {
                res.status(401).set("WWW-Authenticate", challenge(req))
                    .json({ error: "unauthorized", error_description: "The MCP endpoint requires an authenticated user (Authorization: Bearer <token>)" });
                return;
            }
            if (requireAuthentication && options.acceptUnboundTokens !== true && user!.claims[AuthTokenServer.audienceClaim] !== path) {
                res.status(401).set("WWW-Authenticate", challenge(req, "invalid_token"))
                    .json({ error: "invalid_token", error_description: "This endpoint accepts only a token issued for it (OAuth, with resource=<this URL>)" });
                return;
            }
            if (options.permission != undefined && !await PermissionLogic.isAuthorized(options.permission)) {
                res.status(403).json({ error: "forbidden", error_description: `The user lacks the permission ${options.permission.key}` });
                return;
            }
            await serveFetch(handler, req, res);
        };

        // Not through `ws.post`: MCP owns its JSON-RPC envelope, content negotiation and SSE framing. The
        // handler answers GET / DELETE itself (405: there are no sessions to stream to or close).
        for (const verb of ["post", "get", "delete"] as const)
            ws.app[verb](path, (req, res, next) => { handle(req as Request, res as Response).catch(next); });
    }

    export async function buildServer(root: SkillCode): Promise<McpServer> {
        const tools = root.getToolEntriesRecursive()
            .filter(e => e.tool.isUITool !== true); // no chat modal on the other side to answer them

        const server = new McpServer(
            { name: IntroductionSkill.applicationName, version: process.env["npm_package_version"] ?? "1.0.0" },
            {
                // Nothing ever changes within a response's cache lifetime: the lists depend only on the user.
                capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
                instructions: root.getInstruction(null),
                cacheHints: { "server/discover": cacheHint, "tools/list": cacheHint },
            });

        for (const { tool, skill } of tools) {
            const invoke = tool.invoke!;
            server.registerTool(tool.name, {
                description: tool.description ?? "",
                inputSchema: fromJsonSchema(tool.parameters as JsonSchemaType),
                annotations: {
                    readOnlyHint: tool.readOnly === true,
                    destructiveHint: tool.destructive === true,
                },
                _meta: { "altea/skill": skill.name },
            }, async args => {
                try {
                    using _prof = HeavyProfiler.log("Mcp.Tool", () => tool.name);
                    const result = await Transaction.forceNew(() => invoke((args ?? {}) as Record<string, unknown>));
                    return { content: [{ type: "text", text: typeof result === "string" ? result : Serializer.stringify(result ?? null) }] };
                } catch (e) {
                    return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] };
                }
            });
        }

        const files = skillFiles(root);
        if (Object.keys(files).length > 0)
            (await SkillsExtension.load(memorySkillFiles(files), { cacheHint })).attach(server);

        return server;
    }

    /** `SKILL.md` per allowed sub-skill. Agent Skills names are kebab-case: `CurrentServerContextSkill` → `current-server-context`. */
    function skillFiles(root: SkillCode): Record<string, string> {
        const files: Record<string, string> = {};
        for (const { skill } of root.getAllowedSkillsRecursive()) {
            if (skill === root)
                continue;
            const name = skillName(skill);
            files[`${name}/SKILL.md`] = [
                "---",
                `name: ${name}`,
                `description: ${JSON.stringify(skill.shortDescription || skill.name)}`,
                "---",
                "",
                skill.getInstruction(null),
            ].join("\n");
        }
        return files;
    }

    export function skillName(skill: SkillCode): string {
        return stripSkillSuffix(skill.name).replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/([A-Z])([A-Z][a-z])/g, "$1-$2").toLowerCase();
    }

    /** Express → web `Request`, the handler's `Response` → Express. altea parses no body globally, so the stream is unread. */
    async function serveFetch(handler: McpHttpHandler, req: Request, res: Response): Promise<void> {
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers))
            if (value != undefined)
                headers.set(key, Array.isArray(value) ? value.join(", ") : value);

        const abort = new AbortController();
        res.on("close", () => abort.abort());

        const hasBody = req.method !== "GET" && req.method !== "HEAD";
        const request = new globalThis.Request(`${req.protocol}://${req.get("host")}${req.originalUrl}`, {
            method: req.method,
            headers,
            body: hasBody ? Readable.toWeb(req) as ReadableStream<Uint8Array> : undefined,
            signal: abort.signal,
            duplex: "half",
        } as RequestInit);

        const response = await handler.fetch(request);
        res.status(response.status);
        response.headers.forEach((value, key) => res.setHeader(key, value));
        if (response.body == null)
            res.end();
        else
            Readable.fromWeb(response.body as import("node:stream/web").ReadableStream).pipe(res);
    }
}
