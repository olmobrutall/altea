import { describe, test, beforeAll, afterAll, afterEach } from "vitest";
import assert from "node:assert/strict";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import { table } from "@altea/altea/server/table";
import { deleteList } from "@altea/altea/server/Database";
import { toInt } from "@altea/altea/data/basics";
import { TypeEntity } from "@altea/altea/data/typeEntity";
import { TypeLogic } from "@altea/altea/server/typeLogic";
import { cleanTypeName } from "@altea/altea/data/registration";
import { UnauthorizedAccessException } from "@altea/altea/server/exceptions";
import { AuthLogic } from "@altea/altea-auth/server/AuthLogic";
import { TypeAuthLogic } from "@altea/altea-auth/server/TypeAuthLogic";
import { RoleEntity, MergeStrategy } from "@altea/altea-auth/data/Role";
import {
    RuleTypeEntity, RuleTypeConditionEntity, RuleTypeConditionEntity_Condition, TypeAllowed, TypeAllowedBasic, TypeConditionSymbol,
} from "@altea/altea-auth/data/Rules";
import { SampleEntity, SampleTypeCondition } from "../data/sample";
import { start, hasDb, asRole, resetAuthCaches } from "./setup";

// signumCompat's application-wide freeze (TypeAuthLogic.isGloballyReadOnly) and per-record read-only
// (TypeAuthLogic.isEntityReadOnly), as they combine with ScriptTS's pre-commit Write check:
//  - the freeze refuses EVERY write of the type at save time, new or existing, whatever the rules say;
//  - a read-only record is not offered for writing (isAllowedFor(Write) is false), but its save is not
//    blocked — Signum's rule — so the pre-commit check evaluates the RULES only (isAllowedByRules).
//
// The writer role writes Sample only through [HighValue] (fallback None), as in saveCheckAtPreCommit.test.ts.
// The tests commit, so every row they write is named `fz-…` and deleted again.

const WriterName = "AuthTest_FreezeWriter";

async function createWriterRole(): Promise<RoleEntity> {
    return await AuthLogic.withDisabled(async () => {
        await dropWriterRole();
        const writer = RoleEntity.create({ name: WriterName, mergeStrategy: MergeStrategy.Union, inheritsFrom: [] });
        await writer.save();
        const caches = await TypeLogic.caches();
        await RuleTypeEntity.create({
            role: writer.toLite(),
            resource: TypeEntity.newLite(caches.typeToId(SampleEntity), cleanTypeName(SampleEntity)),
            fallback: TypeAllowed.None,
            conditionRules: [RuleTypeConditionEntity.create({
                allowed: TypeAllowed.Write,
                conditions: [RuleTypeConditionEntity_Condition.create({
                    symbol: TypeConditionSymbol.newLite(SampleTypeCondition.HighValue.id, SampleTypeCondition.HighValue.key),
                })],
            })],
        }).save();
        resetAuthCaches();
        return writer;
    });
}

async function dropWriterRole(): Promise<void> {
    await AuthLogic.withDisabled(() => Transaction.create(async () => {
        const roles = await table(RoleEntity).filter(r => r.name == WriterName).toArray() as RoleEntity[];
        for (const r of roles) {
            const rules = await table(RuleTypeEntity).filter(rt => rt.role.is(r)).toArray() as RuleTypeEntity[];
            await deleteList(rules);
            await deleteList([r]);
        }
    }));
    resetAuthCaches();
}

const deleteRows = (): Promise<unknown> => AuthLogic.withDisabled(() => Transaction.create(() =>
    table(SampleEntity).filter(s => s.name.startsWith("fz-")).executeDelete()));

const newRow = (name: string, value: number): SampleEntity =>
    SampleEntity.create({ name, secret: "s", confidential: true, value: toInt(value) });

const valueInDb = async (name: string): Promise<number | undefined> =>
    (await ExecutionMode.global(() => table(SampleEntity).filter(s => s.name == name).map(s => s.value).toArray()))[0] as number | undefined;

describe.skipIf(hasDb ? false : "set ALTEA_AUTH_TEST_DB (and run gen) to enable")("type authorization: freeze and read-only records", () => {

    let writer: RoleEntity;
    beforeAll(async () => {
        await start();
        await deleteRows();
        writer = await createWriterRole();
    });
    afterEach(async () => {
        TypeAuthLogic.isGloballyReadOnly = null;
        TypeAuthLogic.isEntityReadOnly = null;
        await deleteRows();
    });
    afterAll(async () => {
        TypeAuthLogic.isGloballyReadOnly = null;
        TypeAuthLogic.isEntityReadOnly = null;
        await deleteRows();
        await dropWriterRole();
    });

    describe("a frozen type", () => {
        test("refuses a NEW row its rules would allow", async () => {
            TypeAuthLogic.isGloballyReadOnly = t => t === SampleEntity;
            await assert.rejects(asRole(writer, () => newRow("fz-new", 5).save()), UnauthorizedAccessException);
            assert.equal(await valueInDb("fz-new"), undefined);
        });

        test("refuses a change to an EXISTING row its rules would allow", async () => {
            await newRow("fz-old", 5).save();
            TypeAuthLogic.isGloballyReadOnly = t => t === SampleEntity;
            await assert.rejects(asRole(writer, async () => {
                const s = await table(SampleEntity).filter(x => x.name == "fz-old").single() as SampleEntity;
                s.value = toInt(7);
                await s.save();
            }), UnauthorizedAccessException);
            assert.equal(await valueInDb("fz-old"), 5);
        });

        test("caps the role at Read, while the configured rules stay as they are", async () => {
            const caches = await TypeLogic.caches();
            const typeId = caches.typeToId(SampleEntity);
            TypeAuthLogic.isGloballyReadOnly = t => t === SampleEntity;
            await asRole(writer, async () => {
                assert.equal(await TypeAuthLogic.maxTypeAllowedUI(typeId), TypeAllowedBasic.Read);
                assert.equal(await TypeAuthLogic.isAllowedForType(typeId, TypeAllowedBasic.Write, false), false);
                assert.equal(await TypeAuthLogic.isAllowedForType(typeId, TypeAllowedBasic.Read, false), true);
            });
        });

        test("does not apply with authorization disabled", async () => {
            TypeAuthLogic.isGloballyReadOnly = t => t === SampleEntity;
            await AuthLogic.withDisabled(() => asRole(writer, () => newRow("fz-disabled", 0).save()));
            assert.equal(await valueInDb("fz-disabled"), 0);
        });
    });

    describe("a read-only record", () => {
        test("is not writable for isAllowedFor, but readable; the same row without the hook is writable", async () => {
            await newRow("fz-ro-ask", 5).save();
            await asRole(writer, async () => {
                const s = await table(SampleEntity).filter(x => x.name == "fz-ro-ask").single() as SampleEntity;
                assert.equal(await TypeAuthLogic.isAllowedFor(s, TypeAllowedBasic.Write, false), true);

                TypeAuthLogic.isEntityReadOnly = e => e instanceof SampleEntity && e.name.startsWith("fz-ro");
                assert.equal(await TypeAuthLogic.isAllowedFor(s, TypeAllowedBasic.Write, false), false);
                assert.equal(await TypeAuthLogic.isAllowedFor(s, TypeAllowedBasic.Read, false), true);
            });
        });

        test("is still SAVED when its rules allow it — the pre-commit check asks the rules only", async () => {
            TypeAuthLogic.isEntityReadOnly = e => e instanceof SampleEntity && e.name.startsWith("fz-ro");
            await asRole(writer, () => newRow("fz-ro-save", 5).save());
            assert.equal(await valueInDb("fz-ro-save"), 5);
        });

        test("is refused when its rules refuse it", async () => {
            TypeAuthLogic.isEntityReadOnly = e => e instanceof SampleEntity && e.name.startsWith("fz-ro");
            await assert.rejects(asRole(writer, () => newRow("fz-ro-no", 0).save()), UnauthorizedAccessException);
            assert.equal(await valueInDb("fz-ro-no"), undefined);
        });
    });
});
