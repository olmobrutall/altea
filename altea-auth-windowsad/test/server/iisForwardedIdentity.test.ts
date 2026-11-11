import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { iisForwardedIdentityProvider, isLoopback } from "../../server/IisForwardedIdentity";

// The IIS-forwarded identity: the header is believed from IIS on this machine (a loopback peer) only.

const request = (remoteAddress: string | undefined, headers: Record<string, string | string[]> = {}): unknown =>
    ({ headers, socket: { remoteAddress } });

describe("isLoopback", () => {
    test("IPv4, IPv6 and IPv4-mapped loopback", () => {
        assert.equal(isLoopback("127.0.0.1"), true);
        assert.equal(isLoopback("127.10.0.3"), true);
        assert.equal(isLoopback("::1"), true);
        assert.equal(isLoopback("::ffff:127.0.0.1"), true);
    });

    test("anything else", () => {
        assert.equal(isLoopback(undefined), false);
        assert.equal(isLoopback("10.0.0.5"), false);
        assert.equal(isLoopback("::ffff:10.0.0.5"), false);
        assert.equal(isLoopback("128.0.0.1"), false);
        assert.equal(isLoopback("127.0.0.1.evil"), false);
    });
});

describe("iisForwardedIdentityProvider", () => {
    const provider = iisForwardedIdentityProvider();

    test("never asks the browser for a ticket", () => {
        assert.equal(provider.challengesBrowser, false);
    });

    test("returns the account IIS forwarded, without a SID", async () => {
        assert.deepEqual(await provider(request("127.0.0.1", { "x-windows-user": "CONTOSO\\jdoe" })),
            { userName: "CONTOSO\\jdoe", sid: null });
        assert.deepEqual(await provider(request("::1", { "x-windows-user": " jdoe@contoso.local " })),
            { userName: "jdoe@contoso.local", sid: null });
    });

    test("refuses the header from a peer that is not IIS on this machine", async () => {
        await assert.rejects(provider(request("10.1.2.3", { "x-windows-user": "CONTOSO\\admin" })), /not IIS on this machine/);
        await assert.rejects(provider(request(undefined, { "x-windows-user": "CONTOSO\\admin" })), /not IIS on this machine/);
    });

    test("ignores X-Forwarded-For: the peer is the socket's", async () => {
        await assert.rejects(provider(request("10.1.2.3", { "x-forwarded-for": "127.0.0.1", "x-windows-user": "CONTOSO\\admin" })),
            /not IIS on this machine/);
    });

    test("null without a header, or with the empty one of an anonymous request", async () => {
        assert.equal(await provider(request("10.1.2.3")), null);
        assert.equal(await provider(request("127.0.0.1")), null);
        assert.equal(await provider(request("127.0.0.1", { "x-windows-user": "" })), null);
    });

    test("refuses more than one account", async () => {
        await assert.rejects(provider(request("127.0.0.1", { "x-windows-user": "CONTOSO\\a, CONTOSO\\b" })), /one account/);
        await assert.rejects(provider(request("127.0.0.1", { "x-windows-user": ["CONTOSO\\a", "CONTOSO\\b"] })), /2 times/);
        await assert.rejects(provider(request("127.0.0.1", { "x-windows-user": "CONTOSO\\a\r\nX: y" })), /one account/);
    });

    test("the header name and the trusted peers are configurable", async () => {
        const custom = iisForwardedIdentityProvider({ header: "X-Remote-User", isTrustedPeer: a => a === "10.0.0.9" });
        assert.deepEqual(await custom(request("10.0.0.9", { "x-remote-user": "CONTOSO\\jdoe" })), { userName: "CONTOSO\\jdoe", sid: null });
        await assert.rejects(custom(request("127.0.0.1", { "x-remote-user": "CONTOSO\\jdoe" })), /refused/);
    });
});
