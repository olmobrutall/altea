import { describe, test, beforeAll } from "vitest";
import assert from "node:assert/strict";
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { Clock } from "@altea/altea/data/utils/clock";
import { toInt } from "@altea/altea/data/basics";
import { AuthTokenServer } from "@altea/altea-auth/server/AuthTokenServer";
import { AuthTokenConfigurationEmbedded } from "@altea/altea-auth/data/AuthToken";
import { UserEntity } from "@altea/altea-auth/data/User";
import { RoleEntity } from "@altea/altea-auth/data/Role";
import { UserWithClaims } from "@altea/altea/data/security";
import type { Lite } from "@altea/altea/data/lite";

const key = "test-encryption-key";

function payload(c = Clock.now.toString(), s?: string): object {
    return { u: 1, ut: "user", r: null, rt: null, ph: null, c, ...(s != null ? { s } : {}) };
}

function gcmToken(p: object): string {
    const k = pbkdf2Sync(Buffer.from(key, "utf8"), Buffer.from("Signum.AuthToken.v1", "utf8"), 100_000, 32, "sha256");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", k, nonce, { authTagLength: 16 });
    const encrypted = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(p), "utf8")), cipher.final()]);
    return Buffer.concat([Buffer.from([1]), nonce, encrypted, cipher.getAuthTag()]).toString("base64");
}

function legacyToken(p: object): string {
    const k = createHash("md5").update(Buffer.from(key, "utf8")).digest();
    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-128-cbc", k, iv);
    return Buffer.concat([iv, cipher.update(Buffer.from(JSON.stringify(p), "utf8")), cipher.final()]).toString("base64");
}

describe("auth token format", () => {
    beforeAll(() => {
        AuthTokenServer.start(key);
        AuthTokenServer.authenticators.splice(0);
    });

    test("an AES-GCM token is read", () => {
        assert.equal(AuthTokenServer.deserializeAuthHeaderToken("Bearer " + gcmToken(payload()))?.ut, "user");
    });

    test("a modified byte is rejected", () => {
        const bytes = Buffer.from(gcmToken(payload()), "base64");
        bytes[bytes.length - 20] ^= 1;
        assert.equal(AuthTokenServer.deserializeAuthHeaderToken(bytes.toString("base64")), null);
    });

    test("a token of the previous AES-CBC format is not read", () => {
        assert.equal(AuthTokenServer.deserializeAuthHeaderToken(legacyToken(payload())), null);
    });

    test("maxIdleTime and maxSessionDuration expire the session", () => {
        const config = AuthTokenConfigurationEmbedded.create({ maxIdleTime: toInt(2), maxSessionDuration: toInt(8) });
        const hoursAgo = (h: number): string => Clock.now.subtract({ hours: h }).toString();

        AuthTokenServer.checkSessionLimits(payload(hoursAgo(1), hoursAgo(7)) as never, config);
        assert.throws(() => AuthTokenServer.checkSessionLimits(payload(hoursAgo(3), hoursAgo(3)) as never, config), /session has expired/);
        assert.throws(() => AuthTokenServer.checkSessionLimits(payload(hoursAgo(1), hoursAgo(9)) as never, config), /session has expired/);
        assert.throws(() => AuthTokenServer.checkSessionLimits(payload(hoursAgo(9)) as never, config), /session has expired/,
            "a token without a session start counts from its creation");
    });

    test("a delegated token carries its delegation and the narrowed role, and is refused without a validator", async () => {
        const user = Object.assign(UserEntity.create({ userName: "user", role: RoleEntity.newLite(1, "Full") }), { id: 3, isNew: false });
        const grant = RoleEntity.newLite(42, "A grant");
        const original = AuthTokenServer.applyDelegation;
        AuthTokenServer.applyDelegation = async (uwc, delegation) => {
            assert.ok(delegation.is(grant));
            uwc.claims["Role"] = RoleEntity.newLite(2, "Narrow");
        };
        try {
            assert.equal(AuthTokenServer.deserializeAuthHeaderToken(await AuthTokenServer.createToken(user))?.u, 3);

            const { token } = await AuthTokenServer.createTokenWithClaims(user, { delegation: grant });
            const claims = AuthTokenServer.tokenUserWithClaims(AuthTokenServer.deserializeAuthHeaderToken(token)!).claims;
            assert.ok((claims["Delegation"] as Lite<RoleEntity>).is(grant));
            assert.equal((claims["Role"] as Lite<RoleEntity>).id, 2);

            await assert.rejects(AuthTokenServer.validateDelegation({ verb: "get", path: "/api/x" }, new UserWithClaims(user.toLite(), claims)), /not accepted/);
        } finally {
            AuthTokenServer.applyDelegation = original;
        }
    });
});
