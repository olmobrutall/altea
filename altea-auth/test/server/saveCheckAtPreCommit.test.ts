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
import { TypeConditionLogic } from "@altea/altea-auth/server/TypeConditionLogic";
import { TypeAuthLogic } from "@altea/altea-auth/server/TypeAuthLogic";
import { RoleEntity, MergeStrategy } from "@altea/altea-auth/data/Role";
import {
    RuleTypeEntity, RuleTypeConditionEntity, RuleTypeConditionEntity_Condition, TypeAllowed, TypeConditionSymbol,
} from "@altea/altea-auth/data/Rules";
import { SampleEntity, SampleTypeCondition } from "../data/sample";
import { start, hasDb, asRole, resetAuthCaches } from "./setup";

// The type-authorization Write check runs at PRE-COMMIT, as Signum's TypeAuthLogic.Transaction_PreRealCommit
// does: the save only collects the rows, and they are checked after every write of the transaction, just
// before the real COMMIT, with TypeAuthLogic.inSave() true. A refusal throws from the commit, so the
// transaction rolls back.
//
// These tests COMMIT (a Transaction.noCommit scope never reaches pre-commit, and the check of a modified row
// reads its committed state on a transaction of its own), so every row they write is named `pc-…` and
// deleted again; the writer role is created once and deleted at the end.

const WriterName = "AuthTest_PreCommitWriter";

/** The role writes Sample only through [HighValue], a DB-ONLY condition (fallback None). */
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
        const roles = await table(RoleEntity).filter(q(r => r.name == WriterName)).toArray();
        for (const r of roles) {
            const rules = await table(RuleTypeEntity).filter(q(rt => rt.role.is(r))).toArray();
            await deleteList(rules);
            await deleteList([r]);
        }
    }));
    resetAuthCaches();
}

const deleteRows = (): Promise<unknown> => AuthLogic.withDisabled(() => Transaction.create(() =>
    table(SampleEntity).filter(q(s => s.name.startsWith("pc-"))).executeDelete()));

/** Committed, with no role: nothing is checked. */
async function seedRow(name: string, value: number): Promise<SampleEntity> {
    const s = SampleEntity.create({ name, secret: "s", confidential: true, value: toInt(value) });
    await s.save();
    return s;
}

const newRow = (name: string, value: number): SampleEntity =>
    SampleEntity.create({ name, secret: "s", confidential: true, value: toInt(value) });

/** The row as the database has it (committed), read ungated. */
const valueInDb = async (name: string): Promise<number | undefined> =>
    (await ExecutionMode.global(() => table(SampleEntity).filter(q(s => s.name == name)).map(q(s => s.value)).toArray()))[0] as number | undefined;

const retrieveByName = async (name: string): Promise<SampleEntity> =>
    await table(SampleEntity).filter(q(s => s.name == name)).single();

function restoreConditions(): void {
    TypeConditionLogic.register(SampleTypeCondition.HighValue, SampleEntity, q(s => s.value > 0), undefined, true);
}

describe.skipIf(hasDb ? false : "set ALTEA_AUTH_TEST_DB (and run gen) to enable")("type authorization: the Write check at pre-commit", () => {

    let writer: RoleEntity;
    beforeAll(async () => {
        await start();
        await deleteRows();
        writer = await createWriterRole();
    });
    afterEach(async () => {
        restoreConditions();
        await deleteRows();
    });
    afterAll(async () => {
        await deleteRows();
        await dropWriterRole();
    });

    describe("a NEW row", () => {
        test.each([
            ["on its own column", () => TypeConditionLogic.register(SampleTypeCondition.HighValue, SampleEntity,
                q(s => s.value > 0), undefined, true)],
            ["through a query that finds the row itself", () => TypeConditionLogic.register(SampleTypeCondition.HighValue, SampleEntity,
                q(s => table(SampleEntity).some(q(o => o.is(s) && o.value > 0)).$v), undefined, true)],
        ])("whose DB-only condition (%s) holds once it exists is allowed", async (_, registerCondition) => {
            registerCondition();
            await asRole(writer, () => newRow("pc-new-ok", 5).save());
            assert.equal(await valueInDb("pc-new-ok"), 5);
        });

        test("whose condition does not hold is refused, and the transaction rolls back", async () => {
            await assert.rejects(asRole(writer, () => newRow("pc-new-no", 0).save()), UnauthorizedAccessException);
            assert.equal(await valueInDb("pc-new-no"), undefined);
        });

        test("created and then modified in the same transaction is checked once, as created, in its final state", async () => {
            await assert.rejects(asRole(writer, () => Transaction.create(async () => {
                const s = newRow("pc-new-mod", 5);
                await s.save();
                s.value = toInt(0);
                await s.save();
            })), UnauthorizedAccessException);
            assert.equal(await valueInDb("pc-new-mod"), undefined);
        });
    });

    describe("an EXISTING row", () => {
        test("modified within its condition is allowed", async () => {
            await seedRow("pc-old-ok", 5);
            const s = await retrieveByName("pc-old-ok");
            s.value = toInt(7);
            await asRole(writer, () => s.save());
            assert.equal(await valueInDb("pc-old-ok"), 7);
        });

        test("modified OUT of its condition is refused (checked after the write)", async () => {
            await seedRow("pc-old-out", 5);
            const s = await retrieveByName("pc-old-out");
            s.value = toInt(0);
            await assert.rejects(asRole(writer, () => s.save()), UnauthorizedAccessException);
            assert.equal(await valueInDb("pc-old-out"), 5);
        });

        test("modified INTO its condition is refused (checked as it was before)", async () => {
            await seedRow("pc-old-in", 0);
            const s = await retrieveByName("pc-old-in");
            s.value = toInt(5);
            await assert.rejects(asRole(writer, () => s.save()), UnauthorizedAccessException);
            assert.equal(await valueInDb("pc-old-in"), 0);
        });
    });

    describe("nested transactions", () => {
        test("a save in a nested transaction is checked at the outer COMMIT, not before", async () => {
            let savedWithoutRefusal = false;
            await assert.rejects(asRole(writer, () => Transaction.create(async () => {
                await Transaction.create(() => newRow("pc-nested", 0).save());
                savedWithoutRefusal = true;
                assert.equal(await ExecutionMode.global(() => table(SampleEntity).count(q(s => s.name == "pc-nested"))), 1,
                    "written, and not yet checked");
            })), UnauthorizedAccessException);
            assert.equal(savedWithoutRefusal, true);
            assert.equal(await valueInDb("pc-nested"), undefined);
        });

        test("a save in a savepoint is checked at the outer COMMIT", async () => {
            await assert.rejects(asRole(writer, () => Transaction.create(() =>
                Transaction.namedSavePoint("pc_sp", () => newRow("pc-sp", 0).save()))), UnauthorizedAccessException);
            assert.equal(await valueInDb("pc-sp"), undefined);
        });

        test("a save in a savepoint that is rolled back is not checked", async () => {
            await asRole(writer, () => Transaction.create(async () => {
                await assert.rejects(Transaction.namedSavePoint("pc_sp", async () => {
                    await newRow("pc-sp-undone", 0).save();
                    throw new Error("undo the savepoint");
                }), /undo the savepoint/);
                await newRow("pc-sp-kept", 5).save();
            }));
            assert.equal(await valueInDb("pc-sp-undone"), undefined);
            assert.equal(await valueInDb("pc-sp-kept"), 5);
        });

        test("a forceNew transaction is checked at its own COMMIT", async () => {
            await asRole(writer, () => Transaction.create(async () => {
                await assert.rejects(Transaction.forceNew(() => newRow("pc-force", 0).save()), UnauthorizedAccessException);
                await newRow("pc-force-outer", 5).save();
            }));
            assert.equal(await valueInDb("pc-force"), undefined);
            assert.equal(await valueInDb("pc-force-outer"), 5);
        });

        test("Transaction.preRealCommitOnly runs the check inside a noCommit scope", async () => {
            await Transaction.noCommit(async () => {
                await asRole(writer, () => newRow("pc-nocommit", 0).save());
                await assert.rejects(Transaction.preRealCommitOnly(), UnauthorizedAccessException);
            });
            await Transaction.noCommit(async () => {
                await asRole(writer, () => newRow("pc-nocommit", 5).save());
                await Transaction.preRealCommitOnly();
            });
        });
    });

    test("disabled authorization saves without the check", async () => {
        await AuthLogic.withDisabled(() => asRole(writer, () => newRow("pc-disabled", 0).save()));
        assert.equal(await valueInDb("pc-disabled"), 0);
    });

    test("global mode saves without the check", async () => {
        await ExecutionMode.global(() => asRole(writer, () => newRow("pc-global", 0).save()));
        assert.equal(await valueInDb("pc-global"), 0);
    });

    describe("TypeAuthLogic.inSave", () => {
        test("is false outside a save", () => {
            assert.equal(TypeAuthLogic.inSave(), false);
        });

        test.each([
            ["in SQL", () => TypeConditionLogic.register(SampleTypeCondition.HighValue, SampleEntity,
                q(s => TypeAuthLogic.inSave() || s.value > 100), undefined, true)],
            ["in memory", () => TypeConditionLogic.registerCompile(SampleTypeCondition.HighValue, SampleEntity,
                q(s => TypeAuthLogic.inSave() || s.value > 100), true)],
        ])("is true while the pre-commit check evaluates a condition, %s", async (_, registerCondition) => {
            await seedRow("pc-insave-old", 0);
            registerCondition();
            const seen: boolean[] = [];
            await asRole(writer, async () => {
                assert.equal(await table(SampleEntity).count(q(s => s.name.startsWith("pc-insave"))), 0,
                    "reading: not in a save, value <= 100");
                const old = await AuthLogic.withDisabled(() => retrieveByName("pc-insave-old"));
                old.secret = "changed";
                const created = newRow("pc-insave-new", 0);
                await Transaction.create(async () => {
                    await old.save();
                    await created.save();
                    seen.push(TypeAuthLogic.inSave());
                });
                seen.push(TypeAuthLogic.inSave());
                assert.equal(TypeConditionLogic.typeConditionsOf(old), undefined, "a value cached in the check stays in the check");
                // Signum fills a created row still inside OnInSave, so it would store `true` here.
                assert.equal(TypeConditionLogic.inTypeCondition(created, SampleTypeCondition.HighValue), false,
                    "the created row keeps its own answer, not the in-save one");
            });
            assert.deepEqual(seen, [false, false]);
            assert.equal(await valueInDb("pc-insave-new"), 0);
        });

        test("without it the same saves are refused", async () => {
            TypeConditionLogic.register(SampleTypeCondition.HighValue, SampleEntity, q(s => s.value > 100), undefined, true);
            await seedRow("pc-insave-old", 0);
            const old = await retrieveByName("pc-insave-old");
            old.secret = "changed";
            await assert.rejects(asRole(writer, () => old.save()), UnauthorizedAccessException);
            await assert.rejects(asRole(writer, () => newRow("pc-insave-new", 0).save()), UnauthorizedAccessException);
            assert.equal(await valueInDb("pc-insave-new"), undefined);
        });
    });
});
