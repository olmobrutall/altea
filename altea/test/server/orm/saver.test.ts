import { beforeAll, describe, it } from "vitest";
import type { PrimaryKey } from "@altea/altea/data/entity";
import { Saver } from "@altea/altea/server/saver";
import { rowsPerStatement } from "@altea/altea/server/save";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import { retrieve } from "@altea/altea/server/Database";
import { Connector } from "@altea/altea/server/connection/connector";
import { hasDb, start, txTest } from "../setup";
import { CountryEntity, LabelEntity, BandEntity, BandEntity_Member, ArtistEntity } from "../../data/music";
import { AlbumEntity } from "../../data/album";
import { LiteImp } from "@altea/altea/data/lite";

// Exercises the graph Saver's cycle handling (Signum's DirectedGraph.FeedbackEdgeSet +
// Forbidden deferred-FK). LabelEntity.owner is a NULLABLE self-reference, so two new
// labels that own each other form a save-time reference cycle: neither can be inserted
// with its owner FK filled because the other has no id yet. The Saver breaks the cycle by
// inserting one with owner = NULL (the feedback edge), then filling it with a deferred
// UPDATE once both ids exist. Before cycle handling landed, `.save()` threw here.
//
// txTest wraps the body in a rolled-back transaction, so the two rows never persist into
// the shared sample database (reads inside still see them — same connection).

describe.skipIf(!hasDb)("SaverTest", () => {
    beforeAll(async () => { await start(); });

    // Two new labels, each the other's owner (a 2-cycle through the nullable owner FK).
    txTest("SaveReferenceCycle", async () => {
        const usa = await table(CountryEntity).first();

        const a = LabelEntity.create({ name: "Cycle A", country: usa, owner: null });
        const b = LabelEntity.create({ name: "Cycle B", country: usa, owner: null });
        // Fat lites (a.k.a. toLiteFat): the owner FK reads the target's *live* id, which is
        // filled once that target is inserted — the whole point of the deferred FK pass.
        a.owner = b.toLite(true);
        b.owner = a.toLite(true);

        await a.save(); // saves the whole reachable graph → both labels, in one transaction

        assert.ok(a.id != null && !a.isNew, "A was inserted");
        assert.ok(b.id != null && !b.isNew, "B was inserted");

        // Read the rows back from the database to prove the cyclic FKs were persisted (not
        // left NULL from the first insert): each label's stored owner points at the other.
        const dbA = await retrieve(LabelEntity, a.id);
        const dbB = await retrieve(LabelEntity, b.id);
        assert.equal(dbA.owner?.id, b.id, "A.owner persisted as B");
        assert.equal(dbB.owner?.id, a.id, "B.owner persisted as A");
    });

    // A self-owning label (a 1-cycle: owner points at itself). The single feedback edge is
    // the entity's own back-reference; it inserts with owner = NULL, then the deferred pass
    // sets owner = its own id.
    txTest("SaveSelfReferenceCycle", async () => {
        const usa = await table(CountryEntity).first();
        const self = LabelEntity.create({ name: "Cycle Self", country: usa, owner: null });
        self.owner = self.toLite(true);

        await self.save();

        assert.ok(self.id != null && !self.isNew);
        const dbSelf = await retrieve(LabelEntity, self.id);
        assert.equal(dbSelf.owner?.id, self.id, "self.owner persisted as itself");
    });

    // Orphan removal: dropping a child from an existing owner's collection and re-saving must
    // DELETE the orphaned row (it's no longer reachable, so it never enters the save set — the
    // saver diffs the owner's snapshot id-list against the current collection).
    txTest("SaveRemovesOrphanedCollectionRows", async () => {
        const artists = (await table(ArtistEntity).orderBy(q(a => a.name)).toArray()).slice(0, 3);
        const band = BandEntity.create({
            name: "Orphan Band",
            members: artists.map(a => BandEntity_Member.create({ member: a })),
            lastAward: null,
            otherAwards: [],
        });
        await band.save();
        assert.equal(band.members.length, 3);

        const removed = band.members[1];
        assert.ok(removed.id != null);

        band.members = band.members.filter((_, i) => i !== 1);
        await band.save();

        // The dropped row is gone; the other two survive, still under the band.
        const survivorCount = await table(BandEntity_Member).filter(q(m => m.id == removed.id)).count();
        assert.equal(survivorCount, 0, "orphaned member row was deleted");
        const dbBand = await retrieve(BandEntity, band.id);
        assert.equal(dbBand.members.length, 2);
    });

    // Signum's Saved runs inside the save, so a handler may query and write: the saver awaits it, and the
    // save does not finish before the handler does.
    txTest("SavedHandlersAreAwaitedInsideTheSave", async () => {
        const events = Connector.current().schema.entityEvents(LabelEntity);
        const seen: string[] = [];
        const handler = async (l: LabelEntity, args: { wasNew: boolean; wasModified: boolean }) => {
            const count = await table(LabelEntity).count(q(x => x.id == l.id));
            seen.push(`${l.name} new=${args.wasNew} modified=${args.wasModified} inDb=${count}`);
        };
        events.saved.push(handler);
        try {
            const usa = await table(CountryEntity).first();
            await LabelEntity.create({ name: "Saved Event", country: usa, owner: null }).save();
            assert.deepEqual(seen, ["Saved Event new=true modified=true inDb=1"]);
        } finally {
            events.saved.splice(events.saved.indexOf(handler), 1);
        }
    });

    // The batching win: a new band with 3 members (same table, same dependency level) is
    // saved with the members going in ONE multi-row INSERT — so the whole graph is 2 insert
    // round-trips (band + members), not 4 (band + 3 × member). Proven by counting the INSERT
    // statements the connector actually issues (on SQL Server the multi-row one is a MERGE).
    txTest("BatchesCollectionInsertsInOneStatement", async () => {
        const artists = (await table(ArtistEntity).orderBy(q(a => a.name)).toArray()).slice(0, 3);
        assert.equal(artists.length, 3, "need 3 seeded artists");

        const band = BandEntity.create({
            name: "Batch Band",
            members: artists.map(a => BandEntity_Member.create({ member: a })),
            lastAward: null,
            otherAwards: [],
        });

        const sqls: string[] = [];
        const previous = Connector.currentLogger;
        Connector.currentLogger = { log: (sql: string) => { sqls.push(sql); } };
        try {
            await band.save();
        } finally {
            Connector.currentLogger = previous;
        }

        const inserts = sqls.filter(s => /\b(insert|merge)\s+into/i.test(s));
        assert.equal(inserts.length, 2, `band + one batched members insert (got ${inserts.length})`);
        // The members statement carries 3 value tuples → two "),(" separators.
        assert.ok(
            inserts.some(s => (s.match(/\)\s*,\s*\(/g) ?? []).length === 2),
            "the 3 member rows are one multi-row VALUES statement");
        assert.ok(band.members.every(m => m.id != null), "every member row got an id");
        assert.equal(new Set(band.members.map(m => m.id)).size, 3, "distinct ids, mapped by position");
    });

    // A collection past the dialect's per-statement limits (SQL Server: 2000 parameters / 1000 VALUES
    // rows) is split into several statements, and every generated id still lands on ITS row: read back
    // in @rowOrder, member i of the database is member i in memory, with the same id and artist.
    txTest("ChunksLargeCollectionInsertsAndMapsIdsToTheirRows", async () => {
        const artists = await table(ArtistEntity).orderBy(q(a => a.name)).toArray();
        const count = 1500;
        const band = BandEntity.create({
            name: "Big Band",
            members: Array.from({ length: count }, (_, i) => BandEntity_Member.create({ member: artists[i % artists.length] })),
            lastAward: null,
            otherAwards: [],
        });

        const sqls: string[] = [];
        const previous = Connector.currentLogger;
        Connector.currentLogger = { log: (sql: string) => { sqls.push(sql); } };
        try {
            await band.save();
        } finally {
            Connector.currentLogger = previous;
        }

        const memberTable = Connector.current().schema.table(BandEntity_Member);
        const memberColumns = Object.keys(memberTable.columns).length - 1; // all but the generated PK
        const expected = Math.ceil(count / rowsPerStatement(Connector.current().isPostgres, memberColumns));
        const memberInserts = sqls.filter(s => /\b(insert|merge)\s+into/i.test(s) && /member/i.test(s));
        assert.equal(memberInserts.length, expected, `members in ${expected} statement(s) of ${memberColumns} columns`);

        const dbBand = await retrieve(BandEntity, band.id);
        assert.equal(dbBand.members.length, count);
        dbBand.members.forEach((m, i) => {
            assert.equal(m.id, band.members[i].id, `row ${i} id`);
            assert.equal(m.member.id, band.members[i].member.id, `row ${i} artist`);
        });
    });

    // One save with two new labels, one whose key is preset and one the database assigns: they go in
    // separate statements (one shape each) instead of one statement built for the first entity's mode.
    txTest("SplitsPresetAndGeneratedIdsOfOneTable", async () => {
        const usa = await table(CountryEntity).first();
        const preset = LabelEntity.create({ name: "Preset Id", country: usa, owner: null });
        const presetId = 900_000_000 as PrimaryKey;
        preset.id = presetId;
        const generated = LabelEntity.create({ name: "Generated Id", country: usa, owner: null });

        await Saver.save([generated, preset]);

        assert.equal(preset.id, presetId, "the preset key is kept");
        assert.ok(generated.id != null && generated.id !== presetId, "the other gets a DB key");
        assert.equal((await retrieve(LabelEntity, presetId)).name, "Preset Id");
        assert.equal((await retrieve(LabelEntity, generated.id)).name, "Generated Id");
    });

    it("rowsPerStatement stays under each dialect's limits", () => {
        assert.equal(rowsPerStatement(false, 3), 666, "SQL Server: 2000 parameters / 3 columns");
        assert.equal(rowsPerStatement(false, 1), 1000, "SQL Server: at most 1000 VALUES rows");
        assert.equal(rowsPerStatement(false, 5000), 1, "a row wider than the budget still goes alone");
        assert.equal(rowsPerStatement(true, 3), 21845, "Postgres: 65535 parameters / 3 columns");
    });
    // Signum's virtual MList sets each row's back reference to `owner.ToLite()`. The saver points it at the owner
    // ENTITY while writing (the id is read at INSERT time) and turns it back into the declared thin lite afterwards —
    // left as the entity, a row saved on its own later dragged its stale owner into the save (a concurrency error).
    txTest("SaveLeavesPartBackReferenceALite", async () => {
        const album = await table(AlbumEntity).filter(q(a => a.songs.length > 0)).first();
        album.name = album.name + "*";
        await album.save();

        for (const row of album.songs) {
            assert.ok(row.album instanceof LiteImp, "the back reference is a lite");
            assert.ok(!((row.album as unknown) instanceof AlbumEntity), "not the owner entity");
            assert.equal(String(row.album.id), String(album.id));
        }
    });
});
