import { describe, test, beforeAll } from "vitest";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import { GlobalLazy } from "@altea/altea/server/globalLazy";
import { isSealed } from "@altea/altea/server/sealing";
import { RoleEntity } from "@altea/altea-auth/data/Role";
import { UserEntity } from "@altea/altea-auth/data/User";
import { UserWithClaims } from "@altea/altea/data/security";
import { UserHolder } from "@altea/altea/server/userHolder";
import { toInt } from "@altea/altea/data/basics";
import { TypeConditionLogic } from "@altea/altea-auth/server/TypeConditionLogic";
import { SampleEntity, SampleTypeCondition } from "../data/sample";
import { start, hasDb } from "./setup";

// Signum's GlobalLazy loads under `EntityCacheType.ForceNewSealed`: what a global lazy holds is shared by
// every request, so it refuses changes. altea freezes what the retriever built while the factory ran.
describe.skipIf(hasDb ? false : "set ALTEA_AUTH_TEST_DB (and run gen) to enable")("a global lazy's entities are sealed", () => {
    beforeAll(async () => { await start(); });

    test("retrieved in the factory: frozen, and a change throws", async () => {
        const lazy = GlobalLazy.withoutInvalidations(() => table(RoleEntity).toArray());
        const roles = await lazy.value();
        assert.ok(roles.length > 0, "the fixture seeds roles");
        const r = roles[0]!;
        assert.ok(isSealed(r));
        assert.throws(() => { (r as { name: string }).name = "changed"; }, TypeError);
        assert.ok(Object.isFrozen(r.inheritsFrom), "its collection is sealed with it");
    });

    // Signum writes a filled value onto the shared entity, so the first user answers for everybody after.
    // Any shared instance, sealed or not: the values are kept per user.
    test.each([["sealed", true], ["not sealed", false]])("a %s entity keeps its condition values per user", async (_label, sealed) => {
        const created = SampleEntity.create({ name: "shared-sample", secret: "s", value: toInt(1) });
        const sample = sealed ? Object.freeze(created) : created;
        const as = (id: number, fn: () => void) =>
            UserHolder.withUser(new UserWithClaims(UserEntity.newLite(toInt(id), "u" + id), {}), async () => fn());

        await as(1, () => TypeConditionLogic.setCached(sample, SampleTypeCondition.HighValue, true));
        await as(1, () => assert.equal(TypeConditionLogic.inTypeCondition(sample, SampleTypeCondition.HighValue), true));
        await as(2, () => assert.equal(TypeConditionLogic.typeConditionsOf(sample), undefined, "nothing of user 1's"));
    });

    test("retrieved outside a lazy: not sealed", async () => {
        const roles = await table(RoleEntity).toArray();
        assert.ok(!isSealed(roles[0]!));
    });
});
