import { describe, test } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import "@altea/altea/server/context.node";
import { UserWithClaims } from "@altea/altea/data/security";
import { AuthenticationException } from "@altea/altea/server/exceptions";
import { UserEntity } from "@altea/altea-auth/data/User";
import { AuthTokenServer } from "@altea/altea-auth/server/AuthTokenServer";
import { ProtectedResources } from "@altea/altea-auth/server/ProtectedResources";

// A token bound to one protected resource (RFC 8707) stays inside it; a token without an audience goes anywhere.

const user = (claims: Record<string, unknown>) => new UserWithClaims(UserEntity.newLite(3, "Anne"), claims);

describe("token audience", () => {
    test("a resource contains its own path and what is below it, nothing else", () => {
        assert.ok(ProtectedResources.contains("/api/mcp", "/api/mcp"));
        assert.ok(ProtectedResources.contains("/api/mcp", "/api/mcp/x"));
        assert.ok(!ProtectedResources.contains("/api/mcp", "/api/mcpx"));
        assert.ok(!ProtectedResources.contains("/api/mcp", "/api/query/x"));
    });

    test("a bound token is refused outside its resource; an unbound one is accepted everywhere", () => {
        const bound = user({ [AuthTokenServer.audienceClaim]: "/api/mcp" });
        AuthTokenServer.checkAudience(bound, "/api/mcp");
        assert.throws(() => AuthTokenServer.checkAudience(bound, "/api/operation/execute"), AuthenticationException);
        assert.throws(() => AuthTokenServer.checkAudience(bound, "/api/mcpx"), AuthenticationException);

        const unbound = user({});
        AuthTokenServer.checkAudience(unbound, "/api/operation/execute");
        AuthTokenServer.checkAudience(unbound, "/api/mcp");
    });

    test("a resource path is normalised: leading slash, no trailing one", () => {
        assert.throws(() => ProtectedResources.register({ path: "api/mcp", scopes: [], niceName: () => "x" }));
        assert.throws(() => ProtectedResources.register({ path: "/api/mcp/", scopes: [], niceName: () => "x" }));
    });
});
