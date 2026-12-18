import { describe, test, beforeAll, afterAll, vi } from "vitest";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import "@altea/altea/data/globals";
import "@altea/altea/server/context.node";

// The OAuth routes over a real socket. What reads the database (the App and Grant caches, the user, the token
// server) is replaced by stubs, so this covers the protocol as the routes wire it, not the caches.

const state = vi.hoisted(() => ({
    usedCodes: new Set<string>(),
    revoked: [] as { grant: unknown; clientId: string }[],
    tokenOptions: [] as Record<string, unknown>[],
}));

vi.mock("@altea/altea-auth-app-grants/server/AppGrantsLogic", async () => {
    const { AppEntity, GrantEntity, AppClientType, AppState } = await import("@altea/altea-auth-app-grants/data/AppGrants");
    const { UserEntity } = await import("@altea/altea-auth/data/User");
    const { hashSecret, OAuthException } = await import("@altea/altea-auth-app-grants/server/OAuthProtocol");

    const app = (id: number, clientId: string, clientType: number, secrets: string[], appState: number = AppState.Active) => ({
        id, clientId, clientType, state: appState, description: null, skipConsent: false,
        redirectUrls: [{ url: "https://app.example/cb" }, { url: "http://127.0.0.1/cb" }],
        clientSecrets: secrets.map(s => ({ hash: hashSecret(s), expiresAt: null })),
        getType: () => AppEntity,
        toLite: () => AppEntity.newLite(id, clientId),
        toString: () => clientId,
    });
    const apps = new Map([["public", app(1, "public", AppClientType.Public, [])], ["confidential", app(2, "confidential", AppClientType.Confidential, ["s3cret"])]]);
    // Apps the CIMD path would have created: one waiting for an administrator, one suspended.
    const authorizing = new Map([...apps,
        ["https://pending.example/client.json", app(4, "https://pending.example/client.json", AppClientType.Public, [], AppState.PendingApproval)],
        ["https://suspended.example/client.json", app(5, "https://suspended.example/client.json", AppClientType.Public, [], AppState.Suspended)]]);
    const grantInfo = (grantId: number, appId: number) => ({ grant: GrantEntity.newLite(grantId), user: UserEntity.newLite(3), app: AppEntity.newLite(appId), role: null });
    const grants = new Map([[GrantEntity.newLite(7).key(), grantInfo(7, 1)], [GrantEntity.newLite(8).key(), grantInfo(8, 2)]]);

    return {
        AppGrantsLogic: {
            isStarted: () => true,
            authorizationCodeLifetimeMinutes: 5,
            maxDelegatedSessionHours: 8,
            activeGrants: { value: async () => grants },
            getActiveApp: async (clientId: string | undefined) => (clientId == null ? null : apps.get(clientId)) ?? null,
            getAuthorizingApp: async (clientId: string | undefined) => {
                if (clientId === "https://broken.example/client.json")
                    throw new OAuthException("invalid_client", "Invalid client metadata document: its client_id is not the URL it was fetched from");
                return (clientId == null ? null : authorizing.get(clientId)) ?? null;
            },
            clientMetadataSupported: () => true,
            getActiveGrant: async (appLite: { id: number }) => [...grants.values()].find(g => g.app.id === appLite.id),
            isValidSecret: (a: { clientSecrets: { hash: string }[] }, secret: string | undefined) => secret != null && a.clientSecrets.some(s => s.hash === hashSecret(secret)),
            newCodeId: () => randomUUIDish(),
            markCodeAsUsed: async (id: string) => state.usedCodes.has(id) ? false : (state.usedCodes.add(id), true),
            revokeGrant: async (grant: unknown, clientId: string) => { state.revoked.push({ grant, clientId }); },
        },
    };
    function randomUUIDish(): string { return Math.random().toString(36).slice(2); }
});

vi.mock("@altea/altea-auth/server/AuthTokenServer", () => ({
    AuthTokenServer: {
        delegationClaim: "Delegation",
        sessionStartClaim: "SessionStart",
        validateDelegatedRequest: undefined,
        deriveKey: () => Buffer.alloc(32, 9),
        deserializeAuthHeaderToken: (raw: string) => raw === "user-token" ? { u: 3, ut: "user", c: "2026-01-01T00:00:00" } : null,
        tokenUserWithClaims: () => ({ claims: {} }),
        checkSessionLimits: () => { },
        configuration: async () => ({}),
        retrieveTokenUser: async () => ({ id: 3, toLite: async () => null }),
        createToken: async (user: { id: number }, options: { delegation: { id: number } }) => {
            state.tokenOptions.push(options);
            return `altea-token-${user.id}-${options.delegation.id}`;
        },
    },
}));

vi.mock("@altea/altea-auth/server/AuthLogic", () => ({ AuthLogic: { withDisabled: <T>(f: () => T) => f() } }));
vi.mock("@altea/altea/server/Database", () => ({ retrieve: async () => ({ id: 3 }) }));

const { createWebServer } = await import("@altea/altea/server/webApi");
const { AppGrantsServer } = await import("@altea/altea-auth-app-grants/server/AppGrantsServer");
const { AuthTokenServer } = await import("@altea/altea-auth/server/AuthTokenServer");
const { UserEntity } = await import("@altea/altea-auth/data/User");
const { GrantEntity } = await import("@altea/altea-auth-app-grants/data/AppGrants");
const { ProtectedResources } = await import("@altea/altea-auth/server/ProtectedResources");

const verifier = randomBytes(40).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");

let server: Server;
let base: string;

beforeAll(async () => {
    const ws = createWebServer();
    // The real gate needs the user scope of altea-auth; the authorize POST reads the user from the form instead.
    (UserEntity as unknown as { current: () => unknown }).current = () => UserEntity.newLite(3);
    AppGrantsServer.start(ws, { allowHttp: true });
    ProtectedResources.register({ path: "/api/mcp", scopes: ["mcp"], niceName: () => "Test MCP server" });
    server = await new Promise<Server>(resolve => { const s = ws.app.listen(0, () => resolve(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>(r => server.close(() => r())));

const authorizeQuery = (overrides: Record<string, string> = {}): Record<string, string> => ({
    response_type: "code", client_id: "public", redirect_uri: "http://127.0.0.1:5555/cb", state: "xyz",
    code_challenge: challenge, code_challenge_method: "S256", scope: "offline_access", ...overrides,
});

function form(body: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
    return { method: "POST", body: new URLSearchParams(body).toString(), headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, redirect: "manual" };
}

async function getCode(overrides: Record<string, string> = {}): Promise<URL> {
    const res = await fetch(`${base}/api/connect/authorize`, form({ ...authorizeQuery(overrides), decision: "allow", grant: overrides["client_id"] === "confidential" ? "8" : "7", altea_token: "user-token" }));
    assert.equal(res.status, 302);
    return new URL(res.headers.get("location")!);
}

describe("authorization endpoint", () => {
    test("a valid request goes to the consent page", async () => {
        const res = await fetch(`${base}/api/connect/authorize?${new URLSearchParams(authorizeQuery())}`, { redirect: "manual" });
        assert.equal(res.status, 302);
        assert.match(res.headers.get("location")!, /^\/appGrants\/authorize\?.*client_id=public/);
    });

    test("an unknown client or redirect URL is answered here, never redirected", async () => {
        const unknown = await fetch(`${base}/api/connect/authorize?${new URLSearchParams(authorizeQuery({ client_id: "nobody" }))}`, { redirect: "manual" });
        assert.equal(unknown.status, 400);
        assert.equal((await unknown.json()).error, "invalid_client");

        const foreign = await fetch(`${base}/api/connect/authorize?${new URLSearchParams(authorizeQuery({ redirect_uri: "https://evil.example/cb" }))}`, { redirect: "manual" });
        assert.equal(foreign.status, 400);
    });

    test("a request without PKCE goes back to the App with an error", async () => {
        const res = await fetch(`${base}/api/connect/authorize?${new URLSearchParams(authorizeQuery({ code_challenge_method: "plain" }))}`, { redirect: "manual" });
        const location = new URL(res.headers.get("location")!);
        assert.equal(location.searchParams.get("error"), "invalid_request");
        assert.equal(location.searchParams.get("state"), "xyz");
    });

    test("allow redirects with a code and the state; deny and a bad token with access_denied", async () => {
        const allowed = await getCode();
        assert.equal(allowed.port, "5555");
        assert.ok(allowed.searchParams.get("code"));
        assert.equal(allowed.searchParams.get("state"), "xyz");

        const denied = await fetch(`${base}/api/connect/authorize`, form({ ...authorizeQuery(), decision: "deny" }));
        assert.equal(new URL(denied.headers.get("location")!).searchParams.get("error"), "access_denied");

        const anonymous = await fetch(`${base}/api/connect/authorize`, form({ ...authorizeQuery(), decision: "allow", grant: "7", altea_token: "forged" }));
        assert.equal(new URL(anonymous.headers.get("location")!).searchParams.get("error"), "access_denied");

        const otherGrant = await fetch(`${base}/api/connect/authorize`, form({ ...authorizeQuery(), decision: "allow", grant: "8", altea_token: "user-token" }));
        assert.equal(new URL(otherGrant.headers.get("location")!).searchParams.get("error"), "access_denied");
    });
});

describe("token endpoint", () => {
    const exchange = (code: string, extra: Record<string, string> = {}) => fetch(`${base}/api/connect/token`, form({
        grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: "http://127.0.0.1:5555/cb", client_id: "public", ...extra,
    }));

    test("a code works once, for the delegated altea token and a refresh token", async () => {
        const code = (await getCode()).searchParams.get("code")!;

        const res = await exchange(code);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("cache-control"), "no-store");
        const body = await res.json();
        assert.equal(body.access_token, "altea-token-3-7");
        assert.equal(body.token_type, "Bearer");
        assert.ok(body.refresh_token);

        const again = await exchange(code);
        assert.equal(again.status, 400);
        assert.equal((await again.json()).error, "invalid_grant");
    });

    test("no refresh token without offline_access", async () => {
        const code = (await getCode({ scope: "" })).searchParams.get("code")!;
        assert.equal((await (await exchange(code)).json()).refresh_token, undefined);
    });

    test("a wrong verifier, redirect URL or client is invalid_grant", async () => {
        assert.equal((await (await exchange((await getCode()).searchParams.get("code")!, { code_verifier: verifier.slice(1) + "A" })).json()).error, "invalid_grant");
        assert.equal((await (await exchange((await getCode()).searchParams.get("code")!, { redirect_uri: "http://127.0.0.1:5556/cb" })).json()).error, "invalid_grant");
        assert.equal((await (await exchange((await getCode()).searchParams.get("code")!, { client_id: "confidential", client_secret: "s3cret" })).json()).error, "invalid_grant");
    });

    test("a public client may not send a secret; a confidential one must, Basic answers 401", async () => {
        const pub = await exchange((await getCode()).searchParams.get("code")!, { client_secret: "x" });
        assert.equal(pub.status, 400);
        assert.equal((await pub.json()).error, "invalid_client");

        const code = (await getCode({ client_id: "confidential", redirect_uri: "https://app.example/cb" })).searchParams.get("code")!;
        const params = { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: "https://app.example/cb" };
        const wrong = await fetch(`${base}/api/connect/token`, form(params, { authorization: "Basic " + Buffer.from("confidential:nope").toString("base64") }));
        assert.equal(wrong.status, 401);
        assert.equal(wrong.headers.get("www-authenticate"), "Basic");

        const ok = await fetch(`${base}/api/connect/token`, form(params, { authorization: "Basic " + Buffer.from("confidential:s3cret").toString("base64") }));
        assert.equal(ok.status, 200);
        assert.equal((await ok.json()).access_token, "altea-token-3-8");
    });

    test("a refresh token gives a new access token; an unsupported grant type is refused", async () => {
        const code = (await getCode()).searchParams.get("code")!;
        const { refresh_token } = await (await exchange(code)).json();

        const refreshed = await fetch(`${base}/api/connect/token`, form({ grant_type: "refresh_token", refresh_token, client_id: "public" }));
        assert.equal(refreshed.status, 200);
        const body = await refreshed.json();
        assert.equal(body.access_token, "altea-token-3-7");
        assert.ok(body.refresh_token);

        const code2 = await fetch(`${base}/api/connect/token`, form({ grant_type: "refresh_token", refresh_token: code, client_id: "public" }));
        assert.equal((await code2.json()).error, "invalid_grant", "a code is not a refresh token");

        const password = await fetch(`${base}/api/connect/token`, form({ grant_type: "password", client_id: "public" }));
        assert.equal((await password.json()).error, "unsupported_grant_type");
    });
});

// altea-cli and TalentRadar: public clients on a loopback redirect, scope=offline_access, no `resource`. They read
// only `code` / `state` / `error` from the callback and `access_token` / `refresh_token` / `expires_in` from the
// token response, and the token they get must keep working on the whole API, so it carries no audience.
describe("clients that send no resource (altea-cli, TalentRadar)", () => {
    const tokenRequest = (body: Record<string, string>) => fetch(`${base}/api/connect/token`, form({ client_id: "public", ...body }));

    test("prompt=consent still reaches the consent page", async () => {
        const res = await fetch(`${base}/api/connect/authorize?${new URLSearchParams(authorizeQuery({ prompt: "consent" }))}`, { redirect: "manual" });
        assert.equal(res.status, 302);
        assert.match(res.headers.get("location")!, /^\/appGrants\/authorize\?.*prompt=consent/);
    });

    test("authorize, token, refresh and revoke give what they read, and no token is bound to a resource", async () => {
        state.tokenOptions.length = 0;
        const callback = await getCode();
        assert.ok(callback.searchParams.get("code"));
        assert.equal(callback.searchParams.get("state"), "xyz");
        assert.equal(callback.searchParams.get("error"), null);

        const issued = await (await tokenRequest({
            grant_type: "authorization_code", code: callback.searchParams.get("code")!, code_verifier: verifier,
            redirect_uri: "http://127.0.0.1:5555/cb",
        })).json();
        assert.equal(typeof issued.access_token, "string");
        assert.equal(typeof issued.refresh_token, "string");
        assert.equal(typeof issued.expires_in, "number");

        const refreshed = await (await tokenRequest({ grant_type: "refresh_token", refresh_token: issued.refresh_token })).json();
        assert.equal(typeof refreshed.access_token, "string");
        assert.equal(typeof refreshed.refresh_token, "string");

        assert.equal(state.tokenOptions.length, 2);
        for (const options of state.tokenOptions)
            assert.equal(options["audience"], undefined);

        state.revoked.length = 0;
        assert.equal((await fetch(`${base}/api/connect/revoke`, form({ token: refreshed.refresh_token, client_id: "public" }))).status, 200);
        assert.equal(state.revoked.length, 1);
    });
});

describe("a client that names a resource (an MCP host)", () => {
    const mcp = () => `${base}/api/mcp`;
    const tokenRequest = (body: Record<string, string>) => fetch(`${base}/api/connect/token`, form({ client_id: "public", ...body }));

    test("the token is bound to the resource, with its scope, and a refresh keeps it", async () => {
        state.tokenOptions.length = 0;
        const callback = await getCode({ resource: mcp(), scope: "mcp offline_access unknown" });
        assert.equal(callback.searchParams.get("iss"), base);

        const res = await tokenRequest({
            grant_type: "authorization_code", code: callback.searchParams.get("code")!, code_verifier: verifier,
            redirect_uri: "http://127.0.0.1:5555/cb", resource: mcp(),
        });
        assert.equal(res.status, 200);
        const issued = await res.json();
        assert.equal(issued.scope, "mcp offline_access");

        const refreshed = await (await tokenRequest({ grant_type: "refresh_token", refresh_token: issued.refresh_token })).json();
        assert.equal(refreshed.scope, "mcp offline_access");
        assert.deepEqual(state.tokenOptions.map(o => o["audience"]), ["/api/mcp", "/api/mcp"]);

        const otherResource = await tokenRequest({ grant_type: "refresh_token", refresh_token: refreshed.refresh_token, resource: `${base}/api/other` });
        assert.equal((await otherResource.json()).error, "invalid_target");
        const widened = await tokenRequest({ grant_type: "refresh_token", refresh_token: (await (await tokenRequest({
            grant_type: "authorization_code", code: (await getCode()).searchParams.get("code")!, code_verifier: verifier, redirect_uri: "http://127.0.0.1:5555/cb",
        })).json()).refresh_token, resource: mcp() });
        assert.equal((await widened.json()).error, "invalid_target", "a token for the whole API cannot be narrowed into another one later");
    });

    test("a resource this server does not serve goes back to the App as invalid_target", async () => {
        for (const resource of [`${base}/api/unknown`, "https://elsewhere.example/api/mcp", `${base}/api/mcp#frag`, "not a url"]) {
            const res = await fetch(`${base}/api/connect/authorize?${new URLSearchParams(authorizeQuery({ resource }))}`, { redirect: "manual" });
            const location = new URL(res.headers.get("location")!);
            assert.equal(location.searchParams.get("error"), "invalid_target", resource);
            assert.equal(location.searchParams.get("iss"), base);
        }
    });

    test("the metadata advertises the resource's scope and the iss parameter", async () => {
        const metadata = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
        assert.deepEqual(metadata.scopes_supported, ["offline_access", "mcp"]);
        assert.equal(metadata.authorization_response_iss_parameter_supported, true);
        assert.equal(metadata.issuer, base);
    });
});

describe("revocation and delegated requests", () => {
    test("revoking a refresh token revokes its Grant; anything else is ignored", async () => {
        const { refresh_token } = await (await fetch(`${base}/api/connect/token`, form({
            grant_type: "authorization_code", code: (await getCode()).searchParams.get("code")!, code_verifier: verifier,
            redirect_uri: "http://127.0.0.1:5555/cb", client_id: "public",
        }))).json();

        state.revoked.length = 0;
        assert.equal((await fetch(`${base}/api/connect/revoke`, form({ token: "garbage", client_id: "public" }))).status, 200);
        assert.equal(state.revoked.length, 0);

        assert.equal((await fetch(`${base}/api/connect/revoke`, form({ token: refresh_token, client_id: "public" }))).status, 200);
        assert.equal(state.revoked.length, 1);
        assert.equal(state.revoked[0]!.clientId, "public");
    });

    test("a delegated request is refused on a revoked Grant and on a denied route", async () => {
        const validate = AuthTokenServer.validateDelegatedRequest!;
        await validate({ verb: "get", path: "/api/query/x" }, {} as never, GrantEntity.newLite(7));
        await assert.rejects(validate({ verb: "get", path: "/api/query/x" }, {} as never, GrantEntity.newLite(99)), /revoked/);
        await assert.rejects(validate({ verb: "post", path: "/api/auth/changePassword" }, {} as never, GrantEntity.newLite(7)), /not available to Apps/);
    });
});

// Client ID Metadata Documents (CIMD): the App itself comes from AppGrantsLogic.getAuthorizingApp, stubbed above; here
// what the routes do with the App it returns or the error it throws.
describe("client metadata documents", () => {
    const pending = "https://pending.example/client.json";

    test("the metadata advertises them", async () => {
        const metadata = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
        assert.equal(metadata.client_id_metadata_document_supported, true);
    });

    test("a refused document is invalid_client, answered here", async () => {
        const res = await fetch(`${base}/api/connect/authorize?${new URLSearchParams(authorizeQuery({ client_id: "https://broken.example/client.json" }))}`, { redirect: "manual" });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.error, "invalid_client");
        assert.match(body.error_description, /client metadata document/);
    });

    test("a pending App reaches the consent page, which can only send the user back", async () => {
        const page = await fetch(`${base}/api/connect/authorize?${new URLSearchParams(authorizeQuery({ client_id: pending }))}`, { redirect: "manual" });
        assert.equal(page.status, 302);
        assert.match(page.headers.get("location")!, /^\/appGrants\/authorize\?/);

        // Even an "allow" with a valid user and Grant: no code until an administrator approves the App.
        const allowed = await fetch(`${base}/api/connect/authorize`, form({ ...authorizeQuery({ client_id: pending }), decision: "allow", grant: "7", altea_token: "user-token" }));
        const location = new URL(allowed.headers.get("location")!);
        assert.equal(location.searchParams.get("error"), "access_denied");
        assert.match(location.searchParams.get("error_description")!, /waiting for an administrator/);
        assert.equal(location.searchParams.get("code"), null);
    });

    test("a pending or suspended App gets no token", async () => {
        for (const clientId of [pending, "https://suspended.example/client.json"]) {
            const res = await fetch(`${base}/api/connect/token`, form({ grant_type: "refresh_token", refresh_token: "x", client_id: clientId }));
            assert.equal((await res.json()).error, "invalid_client", clientId);
        }
        const suspended = await fetch(`${base}/api/connect/authorize?${new URLSearchParams(authorizeQuery({ client_id: "https://suspended.example/client.json" }))}`, { redirect: "manual" });
        assert.equal(suspended.status, 400);
    });
});
