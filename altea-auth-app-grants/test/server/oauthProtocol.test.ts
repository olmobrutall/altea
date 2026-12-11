import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { AppClientType } from "@altea/altea-auth-app-grants/data/AppGrants";
import {
    OAuthException, hashSecret, isRegisteredRedirectUrl, isValidCodeChallenge, newSecret, parseForm, readClientCredentials,
    redirectWith, seal, unseal, verifyPkce, verifySecret, type CodePayload,
} from "@altea/altea-auth-app-grants/server/OAuthProtocol";

const key = randomBytes(32);
const verifier = "a".repeat(20) + "-._~" + "B".repeat(30);
const challenge = createHash("sha256").update(verifier).digest("base64url");

const code: CodePayload = {
    t: "code", id: "c1", client: "cli", user: 3, grant: 7, redirectUri: "https://app.example/cb", challenge, offline: true, exp: Date.now() + 60_000,
};

describe("sealed codes and refresh tokens", () => {
    test("round trip, ids keep their type", () => {
        assert.deepEqual(unseal(key, seal(key, code)), code);
    });

    test("a modified byte, another key or garbage is null", () => {
        const sealed = Buffer.from(seal(key, code), "base64url");
        sealed[sealed.length - 20] ^= 1;
        assert.equal(unseal(key, sealed.toString("base64url")), null);
        assert.equal(unseal(randomBytes(32), seal(key, code)), null);
        assert.equal(unseal(key, "not-a-token"), null);
        assert.equal(unseal(key, undefined), null);
    });
});

describe("PKCE", () => {
    test("S256 only, with a well-formed challenge", () => {
        assert.ok(isValidCodeChallenge(challenge, "S256"));
        assert.ok(!isValidCodeChallenge(challenge, "plain"));
        assert.ok(!isValidCodeChallenge(challenge, undefined));
        assert.ok(!isValidCodeChallenge("short", "S256"));
    });

    test("the verifier must hash to the challenge", () => {
        assert.ok(verifyPkce(verifier, challenge));
        assert.ok(!verifyPkce(verifier + "x", challenge));
        assert.ok(!verifyPkce(undefined, challenge));
    });
});

describe("redirect URLs", () => {
    const urls = [{ url: "https://app.example/cb" }, { url: "http://127.0.0.1/callback" }];

    test("an exact match", () => {
        assert.ok(isRegisteredRedirectUrl({ clientType: AppClientType.Confidential, redirectUrls: urls }, "https://app.example/cb"));
        assert.ok(!isRegisteredRedirectUrl({ clientType: AppClientType.Confidential, redirectUrls: urls }, "https://app.example/cb2"));
        assert.ok(!isRegisteredRedirectUrl({ clientType: AppClientType.Confidential, redirectUrls: urls }, "https://evil.example/cb"));
    });

    test("a public App's loopback URL matches any port, and nothing else does", () => {
        const pub = { clientType: AppClientType.Public, redirectUrls: urls };
        assert.ok(isRegisteredRedirectUrl(pub, "http://127.0.0.1:53211/callback"));
        assert.ok(!isRegisteredRedirectUrl(pub, "http://127.0.0.1:53211/other"));
        assert.ok(!isRegisteredRedirectUrl(pub, "http://localhost:53211/callback"));
        assert.ok(!isRegisteredRedirectUrl({ clientType: AppClientType.Confidential, redirectUrls: urls }, "http://127.0.0.1:53211/callback"));
    });
});

describe("clients", () => {
    test("a secret verifies against its hash, unless expired", () => {
        const secret = newSecret();
        assert.ok(verifySecret([{ hash: hashSecret("other"), expired: false }, { hash: hashSecret(secret), expired: false }], secret));
        assert.ok(!verifySecret([{ hash: hashSecret(secret), expired: true }], secret));
        assert.ok(!verifySecret([{ hash: hashSecret(secret), expired: false }], undefined));
    });

    test("credentials from Basic or from the form, never both", () => {
        const basic = "Basic " + Buffer.from("cli:s3cret").toString("base64");
        assert.deepEqual(readClientCredentials(basic, {}), { clientId: "cli", clientSecret: "s3cret", basic: true });
        assert.deepEqual(readClientCredentials(undefined, { client_id: "cli" }), { clientId: "cli", clientSecret: undefined, basic: false });
        assert.throws(() => readClientCredentials(basic, { client_secret: "x" }), OAuthException);
    });
});

describe("request plumbing", () => {
    test("a repeated parameter is an error", () => {
        assert.deepEqual(parseForm("a=1&b=2"), { a: "1", b: "2" });
        assert.throws(() => parseForm("a=1&a=2"), (e: OAuthException) => e.error === "invalid_request");
    });

    test("the response parameters join the redirect URL's own query", () => {
        assert.equal(redirectWith("https://app.example/cb?x=1", { code: "c", state: undefined }), "https://app.example/cb?x=1&code=c");
    });
});
