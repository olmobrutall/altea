import { describe, test, beforeAll } from "vitest";
import assert from "node:assert/strict";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { Serializer, resolveSerializationAuthContext } from "@altea/altea/data/serializer";
import { toInt } from "@altea/altea/data/basics";
import { PropertyAuthLogic } from "@altea/altea-auth/server/PropertyAuthLogic";
import { SampleEntity } from "../data/sample";
import { start, hasDb, asRole, role, Roles } from "./setup";

// The request deserializer, as Signum's EntityJsonConverter (WebAPI strategy) reads a body: every existing
// entity is the STORED one, the write gate applies to a modified one, and an unmodified one's changes are
// ignored. Manager: Sample type Write, `secret` Read (read-only).

async function storedSample(name: string): Promise<SampleEntity> {
    const s = SampleEntity.create({ name, secret: "stored secret", value: toInt(1) });
    await s.save();
    return s;
}

function bodyOf(entity: SampleEntity, edit: (o: any) => void): string {
    const o = JSON.parse(Serializer.stringify(entity));
    edit(o);
    return JSON.stringify(o);
}

describe.skipIf(hasDb ? false : "set ALTEA_AUTH_TEST_DB (and run gen) to enable")("request deserializer", () => {
    beforeAll(async () => { await start(); });

    test("the write gate applies: a read-only member of a modified entity keeps its stored value", async () => {
        await Transaction.noCommit(async () => {
            const s = await storedSample("req-gate");
            const body = bodyOf(s, o => { o.secret = "hacked"; o.modified = true; });
            const result = await asRole(await role(Roles.Manager), async () =>
                PropertyAuthLogic.deserializeRequest(body, await resolveSerializationAuthContext())) as SampleEntity;
            assert.notEqual(result, s, "a stored instance, not the caller's");
            assert.equal(result.id, s.id);
            assert.equal(result.secret, "stored secret");
        });
    });

    test("an unmodified existing entity is the stored one, its changed values ignored", async () => {
        await Transaction.noCommit(async () => {
            const s = await storedSample("req-unmodified");
            const body = bodyOf(s, o => { o.value = 99; });
            const result = await asRole(await role(Roles.Manager), async () =>
                PropertyAuthLogic.deserializeRequest(body, await resolveSerializationAuthContext())) as SampleEntity;
            assert.equal(result.id, s.id);
            assert.equal(result.value, 1, "the stored value, not the request's");
        });
    });
});
