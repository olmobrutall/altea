import { describe, test, afterEach, vi } from "vitest";
import assert from "node:assert/strict";

// No database: the transaction an authenticator runs in is irrelevant to which header it is offered.
vi.mock("@altea/altea/server/connection/transaction", () => ({
    Transaction: { forceNew: <T>(f: () => T) => f() },
}));

const { AuthTokenServer } = await import("@altea/altea-auth/server/AuthTokenServer");

// A WebSocket's first-frame token is fed to the authenticator chain on a fake request. It must answer on
// the header the token authenticator READS, which integrated Windows sign-in moves to "Altea_Authorization";
// a fixed "Authorization" made every hub login fail there (AlertsHub flooded the exception log).

describe("authenticateSocketToken", () => {
    const original = AuthTokenServer.authHeader;
    afterEach(() => {
        AuthTokenServer.authHeader = original;
        AuthTokenServer.authenticators.splice(0);
    });

    function stubAuthenticator(): void {
        AuthTokenServer.authenticators.splice(0);
        AuthTokenServer.authenticators.push(async req =>
            req.header(AuthTokenServer.authHeader) === "Bearer tok" ? ({ user: "me", claims: {} } as never) : undefined);
    }

    test("the default Authorization header carries the token", async () => {
        stubAuthenticator();
        assert.deepEqual(await AuthTokenServer.authenticateSocketToken("tok"), { user: "me", claims: {} });
    });

    test("behind Windows sign-in the token rides Altea_Authorization", async () => {
        AuthTokenServer.prepareForWindowsAuthentication();
        stubAuthenticator();
        assert.deepEqual(await AuthTokenServer.authenticateSocketToken("tok"), { user: "me", claims: {} });
    });

    test("a token no authenticator accepts is rejected", async () => {
        stubAuthenticator();
        await assert.rejects(AuthTokenServer.authenticateSocketToken("other"), /did not resolve to a user/);
    });
});
