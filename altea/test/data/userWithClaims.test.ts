import { test, describe, afterEach } from "vitest";
import assert from "node:assert/strict";
import type { PrimaryKey } from "@altea/altea/data/entity";
import { UserWithClaims, type IUserEntity } from "@altea/altea/data/security";
import { ArtistEntity } from "./artist";

// `UserWithClaims.create` — the SERVER's way to build a user's claims, which runs the async fillers (a Signum
// `FillClaims` handler that queries) after the constructor's synchronous ones. DB-free: the "query" is a
// promise.

function fakeUser(id: number): IUserEntity {
    const user = ArtistEntity.create({ name: "user" + id });
    user.id = id as PrimaryKey;
    return user as unknown as IUserEntity;
}

describe("UserWithClaims.create", () => {
    const syncBefore = [...UserWithClaims.fillClaims];
    const asyncBefore = [...UserWithClaims.fillClaimsAsync];

    afterEach(() => {
        UserWithClaims.fillClaims.splice(0, UserWithClaims.fillClaims.length, ...syncBefore);
        UserWithClaims.fillClaimsAsync.splice(0, UserWithClaims.fillClaimsAsync.length, ...asyncBefore);
    });

    test("runs the async fillers after the synchronous ones, in order", async () => {
        const order: string[] = [];
        UserWithClaims.fillClaims.push(uwc => { order.push("sync"); uwc.claims["A"] = 1; });
        UserWithClaims.fillClaimsAsync.push(async uwc => {
            await Promise.resolve();
            order.push("async1:" + String(uwc.claims["A"]));
            uwc.claims["B"] = 2;
        });
        UserWithClaims.fillClaimsAsync.push(async uwc => { order.push("async2:" + String(uwc.claims["B"])); });

        const uwc = await UserWithClaims.create(fakeUser(7));

        assert.deepEqual(order, ["sync", "async1:1", "async2:2"]);
        assert.equal(uwc.getClaim("B"), 2);
        assert.equal(uwc.user.id, 7);
    });

    test("the constructor alone does NOT run them — a client-built UserWithClaims has no async claims", () => {
        UserWithClaims.fillClaimsAsync.push(async uwc => { uwc.claims["Async"] = true; });

        const uwc = new UserWithClaims(fakeUser(8));

        assert.equal(uwc.getClaim("Async"), undefined);
    });
});
