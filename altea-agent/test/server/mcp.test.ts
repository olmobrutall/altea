import { describe, test, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import "@altea/altea/data/globals";
import "@altea/altea/server/context.node";
import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { createWebServer } from "@altea/altea/server/webApi";
import type { JsonSchema } from "@altea/altea-agent/server/ChatClient";
import type { SkillCode } from "@altea/altea-agent/server/SkillCode";
import { SkillInstructions } from "@altea/altea-agent/data/SkillCustomization";
import { AgentMcpServer } from "@altea/altea-agent/server/AgentMcpServer";
import { toGeminiSchema } from "@altea/altea-agent/server/Providers/GeminiProvider";
import { AutocompleteSkill } from "@altea/altea-agent/server/Skills/AutocompleteSkill";
import { ChartSkill } from "@altea/altea-agent/server/Skills/ChartSkill";
import { ConfirmUISkill } from "@altea/altea-agent/server/Skills/ConfirmUISkill";
import { CurrentServerContextSkill } from "@altea/altea-agent/server/Skills/CurrentServerContextSkill";
import { EntityUrlSkill } from "@altea/altea-agent/server/Skills/EntityUrlSkill";
import { GetUIContextSkill } from "@altea/altea-agent/server/Skills/GetUIContextSkill";
import { IntroductionSkill } from "@altea/altea-agent/server/Skills/IntroductionSkill";
import { OperationSkill } from "@altea/altea-agent/server/Skills/OperationSkill";
import { RetrieveSkill } from "@altea/altea-agent/server/Skills/RetrieveSkill";
import { SearchSkill, findOptionsSchema } from "@altea/altea-agent/server/Skills/SearchSkill";

// What a foreign MCP host sees: the tools' schemas, the instructions and the answers before logging in. No database.

const skills: SkillCode[] = [new IntroductionSkill(), new AutocompleteSkill(), new SearchSkill(), new RetrieveSkill(), new OperationSkill(),
    new CurrentServerContextSkill(), new EntityUrlSkill(), new ChartSkill(), new GetUIContextSkill(), new ConfirmUISkill()];
const tools = skills.flatMap(s => s.getTools());

/** Every subschema, with its path. */
function* subschemas(schema: JsonSchema, path = ""): Generator<[string, JsonSchema]> {
    yield [path, schema];
    for (const [name, p] of Object.entries(schema.properties ?? {}))
        yield* subschemas(p, `${path}.${name}`);
    if (schema.items != undefined)
        yield* subschemas(schema.items, `${path}[]`);
    for (const [i, s] of ((schema["anyOf"] ?? []) as JsonSchema[]).entries())
        yield* subschemas(s, `${path}|${i}`);
}

describe("tool schemas", () => {
    test("are portable: one type per schema, and none that says nothing", () => {
        assert.ok(tools.length >= 17);
        for (const tool of tools)
            for (const [path, s] of subschemas(tool.parameters)) {
                assert.ok(!Array.isArray(s.type), `${tool.name}${path}: a type array`);
                assert.ok(s.type != undefined || s["anyOf"] != undefined, `${tool.name}${path}: accepts anything`);
            }
    });

    test("a query is always `queryName`, as the instructions call it", () => {
        for (const name of ["QueryTokens", "SubTokens"])
            assert.ok("queryName" in tools.find(t => t.name === name)!.parameters.properties!, name);
        for (const tool of tools)
            for (const [path, s] of subschemas(tool.parameters))
                assert.ok(!("queryKey" in (s.properties ?? {})), tool.name + path);
    });

    // The MCP SDK validates the arguments: a filter value declared as an object refused every text and number.
    test("a filter takes every kind of value", async () => {
        const schema = fromJsonSchema(findOptionsSchema() as JsonSchemaType);
        const issues = async (value: unknown): Promise<unknown> =>
            (await schema["~standard"].validate({ queryName: "Skill", filterOptions: [{ token: "name", operation: "EqualTo", value }] })).issues;
        for (const value of ["x", 1, true, { id: 1 }, ["a", "b"], [1, null]])
            assert.equal(await issues(value), undefined, JSON.stringify(value));
        assert.ok(await issues([[1]]) != undefined);
    });

    test("Gemini gets its own spelling inside anyOf too", () => {
        const value = (toGeminiSchema(findOptionsSchema()) as any).properties.filterOptions.items.properties.value;
        assert.deepEqual(value.anyOf.map((b: { type: string }) => b.type), ["STRING", "NUMBER", "BOOLEAN", "OBJECT", "ARRAY"]);
        assert.deepEqual(value.anyOf[4].items, { anyOf: [{ type: "STRING" }, { type: "NUMBER" }, { type: "BOOLEAN" }, { type: "OBJECT" }], nullable: true });
    });
});

describe("instructions", () => {
    test("an MCP host is told what the application offers, the chatbot who it is", () => {
        const mcp = IntroductionSkill.forMcp().withSubSkill(SkillInstructions.OnDemand, new SearchSkill()).getInstruction(null);
        assert.match(mcp, /^This server gives you access to /);
        assert.match(mcp, /# Skill SearchSkill/);
        assert.doesNotMatch(mcp, /chatbot|<CurrentApplication>/);
        assert.match(new IntroductionSkill().getInstruction(null), /^You are a chatbot of /);
    });
});

describe("the endpoint before logging in", () => {
    let server: Server;
    let base: string;

    beforeAll(async () => {
        const ws = createWebServer();
        AgentMcpServer.start(ws, null!);
        ws.app.get("/{*any}", (_req, res) => { res.type("html").send("<html>spa</html>"); });
        server = await new Promise<Server>(resolve => { const s = ws.app.listen(0, () => resolve(s)); });
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>(r => server.close(() => r())));

    test("every verb gets the challenge (Codex probes with GET)", async () => {
        for (const method of ["GET", "POST", "DELETE"]) {
            const res = await fetch(base + "/api/mcp", { method });
            assert.equal(res.status, 401, method);
            assert.match(res.headers.get("www-authenticate")!, /resource_metadata=".*\/\.well-known\/oauth-protected-resource\/api\/mcp"/);
        }
    });

    test("only the endpoint itself has metadata, not the SPA's page for a wrong address", async () => {
        const metadata = await (await fetch(base + "/.well-known/oauth-protected-resource/api/mcp")).json();
        assert.equal(metadata.resource, base + "/api/mcp");
        assert.deepEqual(metadata.authorization_servers, [base]);
        for (const path of ["", "/", "/other"])
            assert.equal((await fetch(base + "/.well-known/oauth-protected-resource" + path)).status, 404, path);
        assert.equal((await fetch(base + "/home")).status, 200);
    });
});
