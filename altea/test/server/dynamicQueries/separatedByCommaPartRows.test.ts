import { test, describe, beforeAll } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { table } from "@altea/altea/server/table";
import { Connector } from "@altea/altea/server/connection/connector";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { Column, QueryRequest } from "@altea/altea/server/dynamicQuery/requests";
import { SubTokensOptionsAll } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import { CollectionToArrayToken } from "@altea/altea/data/dynamicQuery/tokens/collectionToArrayToken";
import { RootToken } from "@altea/altea/data/dynamicQuery/tokens/rootToken";
import { Lite } from "@altea/altea/data/lite";
import type { Entity, Type } from "@altea/altea/data/entity";
import "@altea/altea/server/dynamicQuery/tokenExpressions";
import { hasDb, start } from "../setup";
import { MusicLogic } from "../MusicLogic";
import { ArtistEntity } from "../../data/artist";
import { BandEntity } from "../../data/band";

// `X.SeparatedByComma…` (Signum's CollectionToArrayToken): the cell is the ARRAY of the leaf's values,
// built by a child sub-query, and the leaf keeps its type — a lite stays a lite, a number a number — so
// the client formats each element with the leaf's own formatter and joins them.

const O = SubTokensOptionsAll;
const sb = new SchemaBuilder();
sb.settings.isPostgres = false;
MusicLogic.start(sb);
sb.complete();

class FakeConnector extends Connector {
    constructor() { super(sb.schema, false, 128); }
    override executeQuery(): Promise<unknown[]> { return Promise.resolve([]); }
    openConnection(): Promise<any> { throw new Error("not used"); }
    closeConnection(): Promise<void> { return Promise.resolve(); }
    cleanDatabase(): Promise<void> { return Promise.resolve(); }
}
const fake = new FakeConnector();

function tokenOf(type: Type<Entity>, path: string): any {
    return path.split(".").reduce<any>((t, s) => t.subToken(s, O), new RootToken(type));
}

function bind(type: Type<Entity>, path: string): void {
    Connector.withConnector(fake, () => table(type).toDQueryable().select([tokenOf(type, path)]).bindProjection());
}

describe("SeparatedByComma (translation)", () => {
    for (const [type, path] of [
        [BandEntity, "Members.SeparatedByComma.Member"],
        [ArtistEntity, "Friends.SeparatedByComma.Friend"],
        [BandEntity, "Members.SeparatedByComma.Member.Name"],
        [BandEntity, "Members.SeparatedByComma.Member.Id"],
        [BandEntity, "Members.SeparatedByCommaDistinct.Member.Sex"],
        [BandEntity, "OtherAwards.SeparatedByComma.Award"],
        [BandEntity, "Members.SeparatedByComma.Member.LastAward"],
        [BandEntity, "Members.SeparatedByComma.Member.Friends.Element.Friend"],
    ] as [Type<Entity>, string][])
        test(`${type.name} ${path} binds`, () => bind(type, path));
});

describe.skipIf(!hasDb)("SeparatedByComma (live)", () => {
    beforeAll(async () => { await start(); });

    async function cells(type: Type<Entity>, path: string): Promise<Map<string, unknown[]>> {
        const rt = await QueryLogic.queries.executeQueryAsync(new QueryRequest(type, [], [], [
            new Column(QueryLogic.getToken(type, "Name", O)),
            new Column(QueryLogic.getToken(type, path, O)),
        ]));
        const result = new Map<string, unknown[]>();
        for (const r of rt.rows) {
            const v = r.value(1);
            assert.ok(Array.isArray(v), `${path} of ${String(r.value(0))} is an array`);
            result.set(r.value(0) as string, v);
        }
        return result;
    }

    const sorted = <T>(xs: T[]) => [...xs].sort();

    test("a reference leaf is an array of lites", async () => {
        const bands = await table(BandEntity).toArray();
        const actual = await cells(BandEntity, "Members.SeparatedByComma.Member");

        assert.ok(bands.some(b => b.members.length > 1), "a band with several members is seeded");
        for (const b of bands) {
            const lites = actual.get(b.name)!;
            assert.ok(lites.every(l => l instanceof Lite), b.name);
            assert.deepEqual(sorted(lites.map(l => (l as Lite<ArtistEntity>).key())), sorted(b.members.map(m => m.member.toLite().key())), b.name);
        }
    });

    test("a lite collection's leaf too", async () => {
        const artists = await table(ArtistEntity).toArray();
        const actual = await cells(ArtistEntity, "Friends.SeparatedByComma.Friend");

        assert.ok(artists.some(a => a.friends.length > 0), "an artist with friends is seeded");
        for (const a of artists)
            assert.deepEqual(sorted(actual.get(a.name)!.map(l => (l as Lite<ArtistEntity>).key())), sorted(a.friends.map(f => f.friend.key())), a.name);
    });

    test("a number leaf stays a number", async () => {
        const bands = await table(BandEntity).toArray();
        const actual = await cells(BandEntity, "Members.SeparatedByComma.Member.Id");
        for (const b of bands)
            assert.deepEqual(sorted(actual.get(b.name)!), sorted(b.members.map(m => m.member.id)), b.name);
    });

    test("Distinct drops repeated values", async () => {
        const bands = await table(BandEntity).toArray();
        const actual = await cells(BandEntity, "Members.SeparatedByCommaDistinct.Member.Sex");
        for (const b of bands)
            assert.deepEqual(sorted(actual.get(b.name)!), sorted([...new Set(b.members.map(m => m.member.sex))]), b.name);
    });

    test("an Element under the ToArray flattens into the same array", async () => {
        const bands = await table(BandEntity).toArray();
        const actual = await cells(BandEntity, "Members.SeparatedByComma.Member.Friends.Element.Friend");
        for (const b of bands)
            assert.deepEqual(sorted(actual.get(b.name)!.map(l => (l as Lite<ArtistEntity>).key())),
                sorted(b.members.flatMap(m => m.member.friends.map(f => f.friend.key()))), b.name);
    });

    test("an @implementedByAll leaf is an array of lites of their concrete types", async () => {
        const bands = await table(BandEntity).toArray();
        const actual = await cells(BandEntity, "Members.SeparatedByComma.Member.LastAward");
        for (const b of bands)
            assert.deepEqual(sorted(actual.get(b.name)!.filter(l => l != null).map(l => (l as Lite<Entity>).key())),
                sorted(b.members.map(m => m.member.lastAward).filter(a => a != null).map(a => a!.toLite().key())), b.name);
    });

    test("at most maxToArrayValues elements", async () => {
        const saved = CollectionToArrayToken.maxToArrayValues;
        CollectionToArrayToken.maxToArrayValues = 1;
        try {
            const actual = await cells(BandEntity, "Members.SeparatedByComma.Member");
            assert.ok([...actual.values()].every(v => v.length <= 1));
            assert.ok([...actual.values()].some(v => v.length == 1));
        } finally {
            CollectionToArrayToken.maxToArrayValues = saved;
        }
    });
});
