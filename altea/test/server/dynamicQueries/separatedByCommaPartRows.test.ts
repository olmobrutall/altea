import { test, describe, beforeAll } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { table } from "@altea/altea/server/table";
import { Connector } from "@altea/altea/server/connection/connector";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { QueryFormatter } from "@altea/altea/server/linq/queryFormatter";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { Column, QueryRequest } from "@altea/altea/server/dynamicQuery/requests";
import { SubTokensOptionsAll } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import { RootToken } from "@altea/altea/data/dynamicQuery/tokens/rootToken";
import type { Entity, Type } from "@altea/altea/data/entity";
import "@altea/altea/server/dynamicQuery/tokenExpressions";
import { hasDb, start } from "../setup";
import { MusicLogic } from "../MusicLogic";
import { ArtistEntity } from "../../data/artist";
import { BandEntity } from "../../data/band";

// `X.SeparatedByComma` over a collection of `@part` rows whose `@valueField` is an entity: the value is
// the element's display string, string-aggregated. Signum's OverloadingSimplifier turns `ToString(sep)` of
// a non-string sequence into `Select(e => e.ToString()).ToString(sep)`; bound the same way here, the
// value's ToString (a @quoted body reading its fields) joins the value's table inside the aggregate's own
// sub-query. Before, it was expanded outside that sub-query and the join had nowhere to go ("Impossible to
// get current source for aliases …").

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

function sqlOf(type: Type<Entity>, path: string): string {
    const token = path.split(".").reduce<any>((t, s) => t.subToken(s, O), new RootToken(type));
    return Connector.withConnector(fake, () =>
        QueryFormatter.format(table(type).toDQueryable().select([token]).bindProjection().select, false).sql);
}

describe("SeparatedByComma over part rows (SQL)", () => {

    test("an entity value aggregates its @quoted toString, joined inside the sub-query", () => {
        const sql = sqlOf(BandEntity, "Members.SeparatedByComma.Member");
        assert.match(sql, /STRING_AGG\(A\.Name, ', '\)[\s\S]*FROM dbo\.Band_Member AS BM\s+LEFT OUTER JOIN dbo\.Artist AS A ON \(BM\.MemberID = A\.ID\)\s+WHERE \(BM\.BandID = B\.ID\)\)/, sql);
    });

    test("a lite value too", () => {
        const sql = sqlOf(ArtistEntity, "Friends.SeparatedByComma.Friend");
        assert.match(sql, /STRING_AGG\(A1\.Name, ', '\)[\s\S]*LEFT OUTER JOIN dbo\.Artist AS A1 ON \(AF\.FriendID = A1\.ID\)/, sql);
    });

    test("a field of the value is the same aggregate", () => {
        assert.match(sqlOf(BandEntity, "Members.SeparatedByComma.Member.Name"), /STRING_AGG\(A\.Name, ', '\)/);
    });

    test("an @implementedBy value aggregates the CASE over its implementations", () => {
        assert.match(sqlOf(BandEntity, "OtherAwards.SeparatedByComma.Award"), /STRING_AGG\(s\d+\.c0, ', '\)[\s\S]*CASE WHEN BOA\.AwardID_GrammyAward IS NOT NULL/);
    });

    test("an @implementedByAll value is still refused", () => {
        assert.throws(() => sqlOf(BandEntity, "Members.SeparatedByComma.Member.LastAward"), /string aggregate \(join\)/);
    });
});

describe.skipIf(!hasDb)("SeparatedByComma over part rows (live)", () => {
    beforeAll(async () => { await start(); });

    const sorted = (s: string | null) => (s ?? "").split(", ").filter(x => x !== "").sort();

    test("each band's members, by name", async () => {
        const rt = await QueryLogic.queries.executeQueryAsync(new QueryRequest(BandEntity, [], [], [
            new Column(QueryLogic.getToken(BandEntity, "Name", O)),
            new Column(QueryLogic.getToken(BandEntity, "Members.SeparatedByComma.Member", O)),
        ]));
        const expected = await table(BandEntity)
            .map(b => ({ name: b.name, members: b.members.map(m => m.member.name).join(", ") }))
            .toArray();

        assert.ok(expected.some(e => sorted(e.members).length > 1), "a band with several members is seeded");
        assert.equal(rt.rows.length, expected.length);
        for (const e of expected) {
            const row = rt.rows.find(r => r.value(0) === e.name)!;
            assert.deepEqual(sorted(row.value(1) as string | null), sorted(e.members), e.name);
        }
    });

    test("each artist's friends, by name", async () => {
        const rt = await QueryLogic.queries.executeQueryAsync(new QueryRequest(ArtistEntity, [], [], [
            new Column(QueryLogic.getToken(ArtistEntity, "Name", O)),
            new Column(QueryLogic.getToken(ArtistEntity, "Friends.SeparatedByComma.Friend", O)),
        ]));
        const expected = await table(ArtistEntity)
            .map(a => ({ name: a.name, friends: a.friends.map(f => f.friend.entity.name).join(", ") }))
            .toArray();

        assert.ok(expected.some(e => sorted(e.friends).length > 0), "an artist with friends is seeded");
        for (const e of expected) {
            const row = rt.rows.find(r => r.value(0) === e.name)!;
            assert.deepEqual(sorted(row.value(1) as string | null), sorted(e.friends), e.name);
        }
    });
});
