import { describe, test } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { reflect } from "@altea/altea/data/reflection";
import { MixinEntity } from "@altea/altea/data/entity";
import { MixinDeclarations } from "@altea/altea/data/mixinDeclarations";
import { AppEntity, AppOrigin, AppState } from "@altea/altea-auth-app-grants/data/AppGrants";
import { OAuthException } from "@altea/altea-auth-app-grants/server/OAuthProtocol";
import {
    fetchClientMetadata, isClientIdUrl, isPublicAddress, maxAgeOf, parseClientIdUrl, validateClientMetadata,
} from "@altea/altea-auth-app-grants/server/ClientMetadata";
import { newMetadataApp, uniqueAppName } from "@altea/altea-auth-app-grants/server/AppGrantsLogic";

// Client ID Metadata Documents: the SSRF guard, the document's checks and the new App, without a network or database.

const url = "https://host.example/oauth/client.json";

function invalidClient(f: () => unknown, pattern: RegExp): void {
    assert.throws(f, (e: unknown) => e instanceof OAuthException && e.error === "invalid_client" && pattern.test(e.description));
}

describe("client_id URLs", () => {
    test("only an https client_id takes the metadata path", () => {
        assert.equal(isClientIdUrl(url), true);
        assert.equal(isClientIdUrl("HTTPS://host.example/c"), true);
        assert.equal(isClientIdUrl("altea-cli"), false);
        assert.equal(isClientIdUrl("http://host.example/c"), false);
        assert.equal(isClientIdUrl(undefined), false);
    });

    test("a document URL needs a path and nothing that hides another target", () => {
        assert.equal(parseClientIdUrl(url).hostname, "host.example");
        invalidClient(() => parseClientIdUrl("https://host.example/"), /no path/);
        invalidClient(() => parseClientIdUrl("https://host.example"), /no path/);
        invalidClient(() => parseClientIdUrl("https://user:pw@host.example/c"), /credentials/);
        invalidClient(() => parseClientIdUrl("https://host.example/c#x"), /fragment/);
        invalidClient(() => parseClientIdUrl("https://host.example/a/../c"), /dot segments/);
        invalidClient(() => parseClientIdUrl("https://host.example/" + "x".repeat(200)), /longer than/);
    });
});

describe("the SSRF guard", () => {
    test("private, loopback, link-local and mapped addresses are not public", () => {
        for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
            "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "not an ip"])
            assert.equal(isPublicAddress(address), false, address);
        for (const address of ["8.8.8.8", "140.82.112.3", "::ffff:8.8.8.8", "2606:4700:4700::1111"])
            assert.equal(isPublicAddress(address), true, address);
    });

    test("a document on a non-public address is refused before connecting", async () => {
        for (const target of ["https://127.0.0.1/c.json", "https://[::1]/c.json", "https://169.254.169.254/latest/meta-data", "https://localhost/c.json"])
            await assert.rejects(fetchClientMetadata(target), (e: unknown) => e instanceof OAuthException && e.error === "invalid_client" && /not public/.test(e.description), target);
    });

    test("an http document is refused", async () => {
        await assert.rejects(fetchClientMetadata("http://host.example/c.json"), /not https/);
    });

    test("Cache-Control sets how long a document is reused, within limits", () => {
        assert.equal(maxAgeOf(undefined), 3_600_000);
        assert.equal(maxAgeOf("public, max-age=7200"), 7_200_000);
        assert.equal(maxAgeOf("max-age=1"), 300_000);
        assert.equal(maxAgeOf("max-age=9999999"), 86_400_000);
        assert.equal(maxAgeOf("no-store"), 300_000);
    });
});

describe("the document", () => {
    const valid = { client_id: url, client_name: "Some Host", redirect_uris: ["https://host.example/cb", "http://127.0.0.1/cb"], token_endpoint_auth_method: "none" };

    test("a valid document gives the name and redirect URLs", () => {
        assert.deepEqual(validateClientMetadata(url, valid), { clientId: url, host: "host.example", clientName: "Some Host", redirectUris: valid.redirect_uris, document: valid });
        assert.equal(validateClientMetadata(url, { ...valid, client_name: undefined }).clientName, "host.example");
    });

    test("it must name itself, be public and list valid redirect URLs", () => {
        invalidClient(() => validateClientMetadata(url, { ...valid, client_id: "https://other.example/c.json" }), /not the URL/);
        invalidClient(() => validateClientMetadata(url, { ...valid, token_endpoint_auth_method: "private_key_jwt" }), /only 'none'/);
        invalidClient(() => validateClientMetadata(url, { ...valid, client_secret: "x" }), /client secret/);
        invalidClient(() => validateClientMetadata(url, { ...valid, redirect_uris: [] }), /non-empty/);
        invalidClient(() => validateClientMetadata(url, { ...valid, redirect_uris: ["http://host.example/cb"] }), /not a valid redirect URL/);
        invalidClient(() => validateClientMetadata(url, [valid]), /JSON object/);
    });
});

// What a Host could put on an App: here, the default limit of its Grants and a tag. A role is only one option.
@reflect
class TestAppMixin extends MixinEntity {
    defaultLimit: string | null = null;
    tag: string | null = null;
}
MixinDeclarations.register(AppEntity, TestAppMixin);

describe("the new App", () => {
    const metadata = validateClientMetadata(url, { client_id: url, client_name: "Some Host", redirect_uris: ["https://host.example/cb"], software_id: "sh-1" });

    test("by default it comes from the document and waits for an administrator", async () => {
        const app = await newMetadataApp(metadata, {}, new Set());
        assert.equal(app.name, "Some Host");
        assert.equal(app.clientId, url);
        assert.equal(app.origin, AppOrigin.Metadata);
        assert.deepEqual(app.redirectUrls.map(r => r.url), ["https://host.example/cb"]);
        assert.equal(app.state, AppState.PendingApproval);
    });

    test("isTrusted decides whether it starts active, from the host or anything in the document", async () => {
        assert.equal((await newMetadataApp(metadata, { isTrusted: m => m.host === "host.example" }, new Set())).state, AppState.Active);
        assert.equal((await newMetadataApp(metadata, { isTrusted: async m => m.document["software_id"] === "other" }, new Set())).state, AppState.PendingApproval);
    });

    test("createApp completes it, mixins included, after isTrusted", async () => {
        const app = await newMetadataApp(metadata, {
            isTrusted: () => true,
            createApp: (a, m) => {
                a.mixin(TestAppMixin).defaultLimit = "ReadOnly";
                a.mixin(TestAppMixin).tag = String(m.document["software_id"]);
                a.description = "Registered by " + m.host;
                assert.equal(a.state, AppState.Active, "createApp sees the state isTrusted chose");
            },
        }, new Set());
        assert.equal(app.mixin(TestAppMixin).defaultLimit, "ReadOnly");
        assert.equal(app.mixin(TestAppMixin).tag, "sh-1");
        assert.equal(app.description, "Registered by host.example");
    });

    test("createApp can refuse the client", async () => {
        await assert.rejects(newMetadataApp(metadata, { createApp: () => { throw new OAuthException("invalid_client", "Not accepted here"); } }, new Set()),
            (e: unknown) => e instanceof OAuthException && e.error === "invalid_client");
    });

    test("a name another App has gets the host", () => {
        assert.equal(uniqueAppName("Claude", "claude.ai", new Set()), "Claude");
        assert.equal(uniqueAppName("Claude", "evil.example", new Set(["claude"])), "Claude (evil.example)");
        assert.equal(uniqueAppName("Claude", "evil.example", new Set(["claude", "claude (evil.example)"])), "evil.example");
    });
});
