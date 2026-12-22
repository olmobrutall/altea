import { describe, test, beforeAll, afterAll, afterEach } from "vitest";
import assert from "node:assert/strict";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { table } from "@altea/altea/server/table";
import { toInt } from "@altea/altea/data/basics";
import { UserHolder } from "@altea/altea/server/userHolder";
import { UserWithClaims } from "@altea/altea/data/security";
import { TypeConditionLogic } from "@altea/altea-auth/server/TypeConditionLogic";
import { TypeAuthLogic } from "@altea/altea-auth/server/TypeAuthLogic";
import { UserEntity } from "@altea/altea-auth/data/User";
import { RoleEntity } from "@altea/altea-auth/data/Role";
import { SampleEntity, SampleTypeCondition } from "../data/sample";
import { start, hasDb, asRole, role, Roles, createHighValueReader, dropHighValueReader } from "./setup";

const ReaderName = "AuthTest_HighValueReader_PerQuery";

// Type conditions as Signum evaluates them: per query, for the running request (TypeConditionLogic /
// AdditionalBindings), with the read filter cleaned without filters (QueryFilterer: `filter: false`), and
// with the read filter's own nesting. (TypeAuthLogic.InSave and the Write check: saveCheckAtPreCommit.test.ts.)
//
// Each test swaps the predicate behind an existing symbol (`replace`), so the fixture needs no new symbol.

const wanted = (): string => (UserHolder.current()?.claims["Wanted"] as string | undefined) ?? "";

function asRoleWanting<R>(r: RoleEntity, wantedName: string, fn: () => Promise<R>): Promise<R> {
    return UserHolder.withUser(new UserWithClaims(UserEntity.newLite(toInt(1), "impersonation"),
        { Role: r.toLite(), Wanted: wantedName }), fn);
}

function restoreConditions(): void {
    TypeConditionLogic.registerCompile(SampleTypeCondition.Public, SampleEntity, q(s => s.confidential === false), true);
    TypeConditionLogic.register(SampleTypeCondition.HighValue, SampleEntity, q(s => s.value > 0), undefined, true);
}

async function seed(): Promise<void> {
    await SampleEntity.create({ name: "pq-hi", secret: "s", confidential: true, value: toInt(5) }).save();
    await SampleEntity.create({ name: "pq-lo", secret: "s", confidential: true, value: toInt(0) }).save();
}

const names = async (): Promise<string[]> =>
    (await table(SampleEntity).filter(q(s => s.name.startsWith("pq-"))).map(q(s => s.name)).toArray()).sort();

describe.skipIf(hasDb ? false : "set ALTEA_AUTH_TEST_DB (and run gen) to enable")("type conditions, per query", () => {

    let restricted: RoleEntity;
    // Reads [HighValue] off retrieved rows, so its rules must name it (Signum's TypeConditionsForBinding).
    let highValueReader: RoleEntity;
    beforeAll(async () => {
        await start();
        restricted = await role(Roles.Restricted);
        highValueReader = await createHighValueReader(ReaderName);
    });
    afterAll(() => dropHighValueReader(ReaderName));
    afterEach(() => restoreConditions());

    // Restricted reads Sample only through [Public].
    test("a read filter whose condition nests another condition", async () => {
        TypeConditionLogic.register(SampleTypeCondition.Public, SampleEntity, q(s => s.inCondition(SampleTypeCondition.HighValue)), undefined, true);
        await Transaction.noCommit(async () => {
            await seed();
            assert.deepEqual(await asRole(restricted, names), ["pq-hi"]);
        });
    });

    test("a read filter whose condition reads its own (filtered) type", async () => {
        TypeConditionLogic.register(SampleTypeCondition.Public, SampleEntity,
            q(s => table(SampleEntity).some(q(o => o.is(s) && o.value > 0)).$v), undefined, true);
        await Transaction.noCommit(async () => {
            await seed();
            assert.deepEqual(await asRole(restricted, names), ["pq-hi"]);
        });
    });

    test("the read filter is the running request's", async () => {
        TypeConditionLogic.register(SampleTypeCondition.Public, SampleEntity, q(s => s.name == wanted()), undefined, true);
        await Transaction.noCommit(async () => {
            await seed();
            assert.deepEqual(await asRoleWanting(restricted, "pq-lo", names), ["pq-lo"]);
            assert.deepEqual(await asRoleWanting(restricted, "pq-hi", names), ["pq-hi"]);
        });
    });

    // Signum's `using (TypeAuthLogic.DisableQueryFilter())`: every query in the scope, sub-queries included,
    // reads without the Read row filter; outside it the filter is back.
    test("withQueryFilterDisabled reads without the row filter", async () => {
        await Transaction.noCommit(async () => {
            await seed();
            assert.deepEqual(await asRole(restricted, names), [], "both rows are confidential: not [Public]");

            const inScope = await asRole(restricted, () => TypeAuthLogic.withQueryFilterDisabled(async () => ({
                names: await names(),
                // a sub-query over the same type, bound inside the scope too
                counts: await table(SampleEntity).filter(q(s => s.name.startsWith("pq-")))
                    .map(q(s => table(SampleEntity).filter(q(o => o.name.startsWith("pq-"))).count().$v)).toArray(),
            })));
            assert.deepEqual(inScope.names, ["pq-hi", "pq-lo"]);
            assert.deepEqual(inScope.counts, [2, 2]);

            assert.deepEqual(await asRole(restricted, names), [], "the scope ended");
        });
    });

    test("a retrieved entity caches the condition values of the request that retrieved it", async () => {
        TypeConditionLogic.register(SampleTypeCondition.HighValue, SampleEntity, q(s => s.name == wanted()), undefined, true);
        await Transaction.noCommit(async () => {
            await seed();
            const retrieve = () => table(SampleEntity).filter(q(s => s.name.startsWith("pq-"))).orderBy(q(s => s.name)).toArray();

            // The values are the retrieving user's: each request reads them as that user.
            await asRoleWanting(highValueReader, "pq-lo", async () => {
                const [hi1, lo1] = await retrieve();
                assert.equal(TypeConditionLogic.inTypeCondition(hi1, SampleTypeCondition.HighValue), false);
                assert.equal(TypeConditionLogic.inTypeCondition(lo1, SampleTypeCondition.HighValue), true);
            });

            await asRoleWanting(highValueReader, "pq-hi", async () => {
                const [hi2, lo2] = await retrieve();
                assert.equal(TypeConditionLogic.inTypeCondition(hi2, SampleTypeCondition.HighValue), true);
                assert.equal(TypeConditionLogic.inTypeCondition(lo2, SampleTypeCondition.HighValue), false);
            });

            const [hi3] = await retrieve();
            assert.equal(TypeConditionLogic.typeConditionsOf(hi3), undefined, "no role, no binding (Signum's ShouldSet)");
        });
    });
});

