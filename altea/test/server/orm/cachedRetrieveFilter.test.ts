import { test, describe, afterEach } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { Connector } from "@altea/altea/server/connection/connector";
import { Expression } from "@altea/altea/server/linq/expressions";
import { QueryFilterResult, type QueryFilterOptions } from "@altea/altea/server/schema/entityEvents";
import { registerCacheController, unregisterCacheController, type CacheController } from "@altea/altea/server/cache";
import { retrieve, retrieveList } from "@altea/altea/server/Database";
import { EntityNotFoundException } from "@altea/altea/server/exceptions";
import type { Entity, PrimaryKey, Type } from "@altea/altea/data/entity";
import type { Quoted } from "quote-transformer/quoted";
import { MusicLogic } from "../MusicLogic";
import { seedTypeCachesForTest } from "../seedTypeCaches";
import { CountryEntity } from "../../data/label";

// A CACHED retrieve and the row filters, as Signum's Database.Retrieve / RetrieveList do it: the cache serves
// the rows only when every active filter has an in-memory form (FilterQueryResult.InMemoryFunction), which
// is then applied to what it served — a row it rejects is NOT FOUND, as the filtered query would leave it
// out. A filter with a SQL predicate only sends the retrieve to the database. Cache-served rows also raise
// EntityEvents.retrievedFromCache, once per batch, before `retrieved`.
// Offline: a fake connector COUNTS queries, which tells the two paths apart.

class CountingConnector extends Connector {
    queries = 0;
    constructor(schema: any) { super(schema, false, 128); }
    override executeQuery(): Promise<unknown[]> { this.queries++; return Promise.resolve([]); }
    openConnection(): Promise<any> { throw new Error("not used"); }
    closeConnection(): Promise<void> { return Promise.resolve(); }
    cleanDatabase(): Promise<void> { return Promise.resolve(); }
}

const sb = new SchemaBuilder();
sb.settings.isPostgres = false;
MusicLogic.start(sb);
sb.complete();
seedTypeCachesForTest(sb.schema);
const connector = new CountingConnector(sb.schema);

const rows = new Map<string, string>([["1", "Spain"], ["2", "Wakanda"]]);

class FakeCountryCache implements CacheController<CountryEntity> {
    completed = 0;
    readonly enabled = true;
    readonly isLoaded = true;
    load(): Promise<void> { return Promise.resolve(); }
    complete(entity: CountryEntity): void {
        this.completed++;
        entity.name = rows.get(String(entity.id))!;
    }
    exists(id: PrimaryKey): boolean { return rows.has(String(id)); }
    getAllIds(): PrimaryKey[] { return [...rows.keys()].map(k => Number(k) as PrimaryKey); }
    tryGetLite(): null { return null; }
    requestByBackReference(): CountryEntity[] { return []; }
}

const events = sb.schema.entityEvents(CountryEntity);
type Hook = (options: QueryFilterOptions) => QueryFilterResult<CountryEntity> | ReturnType<typeof Expression.fromQuotedLambda> | undefined;
const installed: Hook[] = [];
function install(hook: Hook): void { events.queryFilter.push(hook as never); installed.push(hook); }

const notWakanda: Quoted<(c: CountryEntity) => boolean> = q(c => c.name != "Wakanda");
const sqlOf = (o: QueryFilterOptions) => Expression.fromQuotedLambda(notWakanda as never, [o.elementType]);

let cache: FakeCountryCache;
function run<R>(fn: () => Promise<R>): Promise<R> {
    connector.queries = 0;
    cache = new FakeCountryCache();
    registerCacheController(CountryEntity as Type<Entity>, cache as CacheController);
    return Connector.withConnector(connector, fn);
}

afterEach(() => {
    unregisterCacheController(CountryEntity as Type<Entity>);
    for (const h of installed.splice(0))
        events.queryFilter.splice(events.queryFilter.indexOf(h as never), 1);
    events.retrievedFromCache.splice(0);
    events.retrieved.splice(0);
});

const id = (n: number) => n as PrimaryKey;

describe("cached retrieve and row filters", () => {

    test("no filter: served from the cache, no query", async () => {
        const list = await run(() => retrieveList(CountryEntity, [id(1), id(2)]));
        assert.deepEqual(list.map(c => c.name), ["Spain", "Wakanda"]);
        assert.equal(connector.queries, 0);
    });

    test("a filter with an in-memory form: the cache serves, the rejected row is not found", async () => {
        install(o => new QueryFilterResult<CountryEntity>(sqlOf(o), e => e.name != "Wakanda"));

        const spain = await run(() => retrieve(CountryEntity, id(1)));
        assert.equal(spain.name, "Spain");
        assert.equal(connector.queries, 0);

        await assert.rejects(run(() => retrieve(CountryEntity, id(2))), EntityNotFoundException);
        assert.equal(connector.queries, 0, "rejected in memory, not re-asked of the database");
    });

    test("a filter WITHOUT an in-memory form sends the retrieve to the database", async () => {
        install(o => sqlOf(o));
        // The counting connector returns no rows, so the database path reports the row as not found.
        await assert.rejects(run(() => retrieve(CountryEntity, id(1))), EntityNotFoundException);
        assert.ok(connector.queries > 0, "queried");
        assert.equal(cache.completed, 0, "the cache was not used");
    });

    test("an in-memory form may answer through a Promise (a cache read the first time)", async () => {
        install(o => new QueryFilterResult<CountryEntity>(sqlOf(o), async e => e.name != "Wakanda"));
        assert.equal((await run(() => retrieve(CountryEntity, id(1)))).name, "Spain");
        await assert.rejects(run(() => retrieve(CountryEntity, id(2))), EntityNotFoundException);
        assert.equal(connector.queries, 0);
    });

    test("a hook that does not apply (undefined) leaves the cache serving", async () => {
        install(() => undefined);
        const list = await run(() => retrieveList(CountryEntity, [id(2)]));
        assert.equal(list[0].name, "Wakanda");
        assert.equal(connector.queries, 0);
    });

    test("retrievedFromCache gets the served batch once, before Retrieved", async () => {
        const order: string[] = [];
        events.retrievedFromCache.push(async es => { order.push(`fromCache:${es.map(e => e.name).join(",")}`); });
        events.retrieved.push(e => { order.push(`retrieved:${e.name}`); });
        await run(() => retrieveList(CountryEntity, [id(1), id(2)]));
        assert.deepEqual(order, ["fromCache:Spain,Wakanda", "retrieved:Spain", "retrieved:Wakanda"]);
    });
});
