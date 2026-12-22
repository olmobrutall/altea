import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { bindAndOptimize, table } from "@altea/altea/server/table";
import { Connector } from "@altea/altea/server/connection/connector";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { QueryFormatter } from "@altea/altea/server/linq/queryFormatter";
import { ProjectionExpression } from "@altea/altea/server/linq/expressions.sql";
import { LiteImp, type Lite } from "@altea/altea/data/lite";
import { Query } from "@altea/altea/server/query";
import { MusicLogic } from "../MusicLogic";
import { ArtistEntity, AlbumEntity } from "../../data/music";

// Signum's SmartEqualizer.ConditionalEquals: a conditional REFERENCE (`c ? x.a : y.b`) compared with a lite
// is compared branch by branch, never as a raw parameter. DB-free: the SQL is only formatted.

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

const artistLite = new LiteImp(7, ArtistEntity, "Seven") as unknown as Lite<ArtistEntity>;
const conditionalEquals = table(AlbumEntity)
    .filter(q(al => (al.author instanceof ArtistEntity ? (al.author as ArtistEntity).toLite() : null) == artistLite));

describe("equality over a conditional reference", () => {
    test("compares the branches by id", () => {
        const sql = Connector.withConnector(fake, () => {
            const proj = bindAndOptimize((conditionalEquals as unknown as Query<AlbumEntity>).expression, sb.schema, false, true) as ProjectionExpression;
            return QueryFormatter.format(proj.select, false).sql.toLowerCase();
        });
        assert.match(sql, /authorid_artist = @p/, sql);
        assert.doesNotMatch(sql, /case when/, sql);
    });
});
