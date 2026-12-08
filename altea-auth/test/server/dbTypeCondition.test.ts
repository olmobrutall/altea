import { describe, test, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { table } from "@altea/altea/server/table";
import { toInt } from "@altea/altea/data/basics";
import { TypeConditionLogic } from "@altea/altea-auth/server/TypeConditionLogic";
import type { RoleEntity } from "@altea/altea-auth/data/Role";
import { SampleEntity, SampleTypeCondition } from "../data/sample";
import { Serializer, resolveSerializationAuthContext, prepareSerializationAuth } from "@altea/altea/data/serializer";
import { start, hasDb, asRole, role, Roles, createHighValueReader, dropHighValueReader } from "./setup";

const ReaderName = "AuthTest_HighValueReader_Db";

// Phase 4: DB-eval type conditions. SampleTypeCondition.HighValue is registered WITHOUT an in-memory
// predicate, so `inTypeCondition` can only answer after `fillTypeConditions` evaluates its `@quoted`
// predicate (`s.value > 0`) in SQL and caches the boolean per entity.
describe.skipIf(hasDb ? false : "set ALTEA_AUTH_TEST_DB (and run gen) to enable")("DB-eval type conditions (fillTypeConditions)", () => {

    let highValueReader: RoleEntity;
    beforeAll(async () => {
        await start();
        highValueReader = await createHighValueReader(ReaderName);
    });
    afterAll(() => dropHighValueReader(ReaderName));

    test("a DB-only condition throws until filled, then reads the SQL-evaluated boolean per entity", async () => {
        await Transaction.noCommit(async () => {
            const hi = SampleEntity.create({ name: "hi-value", secret: "s", value: toInt(5) });
            const lo = SampleEntity.create({ name: "lo-value", secret: "s", value: toInt(0) });
            await hi.save();
            await lo.save();

            // Not yet filled → no in-memory predicate → throws.
            assert.throws(() => TypeConditionLogic.inTypeCondition(hi, SampleTypeCondition.HighValue), /fillTypeConditions/);

            await TypeConditionLogic.fillTypeConditions([hi, lo]);

            assert.equal(TypeConditionLogic.inTypeCondition(hi, SampleTypeCondition.HighValue), true, "value 5 > 0");
            assert.equal(TypeConditionLogic.inTypeCondition(lo, SampleTypeCondition.HighValue), false, "value 0 is not > 0");
            // The in-memory conditions still evaluate live (no fill needed).
            assert.equal(TypeConditionLogic.inTypeCondition(lo, SampleTypeCondition.Public), true, "confidential=false ⇒ Public");
        });
    });

    // Retrieving an entity through the ORM folds each DB-only
    // condition into the SELECT and caches the boolean per row — so `inTypeCondition` works with NO explicit
    // `fillTypeConditions` call (0 extra queries). This is the additional-binding path.
    test("a retrieved entity is filled by the additional binding (no explicit fill)", async () => {
        await Transaction.noCommit(async () => {
            await SampleEntity.create({ name: "retr-hi", secret: "s", value: toInt(7) }).save();
            await SampleEntity.create({ name: "retr-lo", secret: "s", value: toInt(0) }).save();

            // Fresh retrieve → a new Retriever/identity map, so these are freshly-materialised instances the
            // additional binding stamped during projection (NOT the saved ones, whose cache the no-role save
            // path never fills). Read as a role whose rules name the condition: the binding exists only where
            // authorization applies and the role uses the condition.
            const rows = await asRole(highValueReader, () =>
                table(SampleEntity).filter(s => s.name == "retr-hi" || s.name == "retr-lo").toArray()) as SampleEntity[];
            const hi = rows.find(r => r.name === "retr-hi")!;
            const lo = rows.find(r => r.name === "retr-lo")!;

            assert.ok(TypeConditionLogic.typeConditionsOf(hi) != null, "cache populated on retrieve, no explicit fill");
            assert.equal(TypeConditionLogic.inTypeCondition(hi, SampleTypeCondition.HighValue), true, "value 7 > 0");
            assert.equal(TypeConditionLogic.inTypeCondition(lo, SampleTypeCondition.HighValue), false, "value 0 not > 0");
        });
    });

    // Signum's TypeConditionsForBinding: a role whose rules for the type name no condition (the super user's
    // plain Write) gets no condition column, so no per-row condition subquery runs for it.
    test("a role whose rules do not name the condition gets no retrieve-time binding", async () => {
        await Transaction.noCommit(async () => {
            await SampleEntity.create({ name: "retr-super", secret: "s", value: toInt(7) }).save();
            const rows = await asRole(await role(Roles.Super), () =>
                table(SampleEntity).filter(s => s.name == "retr-super").toArray()) as SampleEntity[];
            assert.equal(rows.length, 1);
            assert.equal(TypeConditionLogic.typeConditionsOf(rows[0]!), undefined, "no condition was bound for this role");
        });
    });
});

// Signum's InTypeCondition loads a missing value on demand (FillTypeConditions). The serializer here is
// synchronous, so the response is filled before it is written: an entity read in global mode or saved
// earlier in the request has no value yet, and property auth used to throw while serializing it.
describe.skipIf(hasDb ? false : "set ALTEA_AUTH_TEST_DB (and run gen) to enable")("serializing an entity with no condition values yet", () => {

    let highValueReader: RoleEntity;
    beforeAll(async () => {
        await start();
        highValueReader = await createHighValueReader(ReaderName + "_Ser");
    });
    afterAll(() => dropHighValueReader(ReaderName + "_Ser"));

    test("prepare fills the response's stored entities, so the synchronous serializer can read them", async () => {
        await Transaction.noCommit(async () => {
            const hi = SampleEntity.create({ name: "ser-hi", secret: "s", value: toInt(5) });
            await hi.save();
            assert.equal(TypeConditionLogic.typeConditionsOf(hi), undefined, "saved, never retrieved: nothing cached");

            await asRole(highValueReader, async () => {
                const response = { entity: hi, extra: [hi] };
                const authContext = await resolveSerializationAuthContext();
                let written = false;
                await prepareSerializationAuth(response, () => {
                    assert.equal(TypeConditionLogic.inTypeCondition(hi, SampleTypeCondition.HighValue), true, "filled by prepare");
                    assert.doesNotThrow(() => Serializer.stringify(response, { authContext }));
                    written = true;
                });
                assert.ok(written);
            });
            // A value loaded for one user's response must not stay on an instance another request may share.
            assert.equal(TypeConditionLogic.typeConditionsOf(hi), undefined, "nothing left behind after the response");
        });
    });

    test("a role whose rules name no condition is not filled", async () => {
        await Transaction.noCommit(async () => {
            const e = SampleEntity.create({ name: "ser-super", secret: "s", value: toInt(5) });
            await e.save();
            await asRole(await role(Roles.Super), () => prepareSerializationAuth(e, () => {
                assert.equal(TypeConditionLogic.typeConditionsOf(e), undefined, "no query for a role that does not need it");
            }));
        });
    });
});
