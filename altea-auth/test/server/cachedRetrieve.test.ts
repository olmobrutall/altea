import { describe, test, beforeAll, afterAll, afterEach } from "vitest";
import assert from "node:assert/strict";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import { table } from "@altea/altea/server/table";
import { retrieve } from "@altea/altea/server/Database";
import { EntityNotFoundException } from "@altea/altea/server/exceptions";
import { registerCacheController, unregisterCacheController, type CacheController } from "@altea/altea/server/cache";
import { toInt } from "@altea/altea/data/basics";
import type { Entity, PrimaryKey, Type } from "@altea/altea/data/entity";
import { TypeConditionLogic } from "@altea/altea-auth/server/TypeConditionLogic";
import type { RoleEntity } from "@altea/altea-auth/data/Role";
import { SampleEntity, SampleTypeCondition } from "../data/sample";
import { start, hasDb, asRole, role, Roles, createHighValueReader, dropHighValueReader } from "./setup";

// A CACHED conditioned type, as Signum serves one: the cache answers the retrieve and the row filter is
// applied IN MEMORY (TypeAuthLogic's FilterQueryResult twin, `isAllowedFor`), so a row the role may not read
// is not found; and the DB-only conditions the role uses are filled for cache-served rows
// (EntityEvents.retrievedFromCache), as the additional binding fills them for queried ones.
// The cache is a stand-in controller over rows read in global mode — what matters is that the retrieve
// goes through it, not the database.

const ReaderName = "AuthTest_HighValueReader_Cached";

type Row = { name: string; secret: string; confidential: boolean; value: number };

class SampleCache implements CacheController<SampleEntity> {
    completed = 0;
    readonly enabled = true;
    readonly isLoaded = true;
    constructor(private readonly rows: Map<string, Row>) { }
    load(): Promise<void> { return Promise.resolve(); }
    complete(e: SampleEntity): void {
        this.completed++;
        const r = this.rows.get(String(e.id))!;
        e.name = r.name; e.secret = r.secret; e.confidential = r.confidential; e.value = toInt(r.value);
        e.panels = [];
    }
    exists(id: PrimaryKey): boolean { return this.rows.has(String(id)); }
    getAllIds(): PrimaryKey[] { return [...this.rows.keys()] as unknown as PrimaryKey[]; }
    tryGetLite(): null { return null; }
    requestByBackReference(): SampleEntity[] { return []; }
}

async function cacheOf(names: string[]): Promise<SampleCache> {
    const rows = await ExecutionMode.global(() => table(SampleEntity).filter(q(s => names.includes(s.name)))
        .map(q(s => ({ id: s.id, name: s.name, secret: s.secret, confidential: s.confidential, value: s.value }))).toArray());
    const cache = new SampleCache(new Map(rows.map(r => [String(r.id), r as Row])));
    registerCacheController(SampleEntity as Type<Entity>, cache as CacheController);
    return cache;
}

const idOf = (name: string): Promise<PrimaryKey> =>
    ExecutionMode.global(async () => (await table(SampleEntity).filter(q(s => s.name == name)).map(q(s => s.id)).single()) as PrimaryKey);

describe.skipIf(hasDb ? false : "set ALTEA_AUTH_TEST_DB (and run gen) to enable")("cached retrieve under type authorization", () => {

    let restricted: RoleEntity;
    let highValueReader: RoleEntity;
    beforeAll(async () => {
        await start();
        restricted = await role(Roles.Restricted);
        highValueReader = await createHighValueReader(ReaderName);
    });
    afterAll(() => dropHighValueReader(ReaderName));
    afterEach(() => unregisterCacheController(SampleEntity as Type<Entity>));

    test("the row filter applies in memory: a row the role may not read is not found", async () => {
        await Transaction.noCommit(async () => {
            await SampleEntity.create({ name: "cr-public", secret: "s", confidential: false, value: toInt(1) }).save();
            await SampleEntity.create({ name: "cr-secret", secret: "s", confidential: true, value: toInt(1) }).save();
            const cache = await cacheOf(["cr-public", "cr-secret"]);
            const publicId = await idOf("cr-public");
            const secretId = await idOf("cr-secret");

            // Restricted reads Sample only through [Public] (confidential = false).
            const pub = await asRole(restricted, () => retrieve(SampleEntity, publicId));
            assert.equal(pub.name, "cr-public");
            assert.ok(cache.completed > 0, "served by the cache");

            await assert.rejects(asRole(restricted, () => retrieve(SampleEntity, secretId)), EntityNotFoundException);
        });
    });

    test("the DB-only conditions the role uses are filled on cache-served rows", async () => {
        await Transaction.noCommit(async () => {
            await SampleEntity.create({ name: "cr-hi", secret: "s", value: toInt(9) }).save();
            await SampleEntity.create({ name: "cr-lo", secret: "s", value: toInt(0) }).save();
            const cache = await cacheOf(["cr-hi", "cr-lo"]);

            const hi = await asRole(highValueReader, async () => retrieve(SampleEntity, await idOf("cr-hi")));
            const lo = await asRole(highValueReader, async () => retrieve(SampleEntity, await idOf("cr-lo")));
            assert.ok(cache.completed >= 2, "served by the cache");
            // The values are the retrieving user's: read them as that user.
            await asRole(highValueReader, async () => {
                assert.equal(TypeConditionLogic.inTypeCondition(hi, SampleTypeCondition.HighValue), true);
                assert.equal(TypeConditionLogic.inTypeCondition(lo, SampleTypeCondition.HighValue), false);
            });
        });
    });
});
