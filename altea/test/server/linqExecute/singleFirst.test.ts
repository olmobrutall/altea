import { test, beforeAll, describe } from "vitest";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import "@altea/altea/data/globals"; // String.startsWith / … (SQL-mappable)
import { hasDb, start } from "../setup";
import {
    ArtistEntity, BandEntity, LabelEntity, AlbumEntity, ConfigEntity, Sex,
} from "../../data/music";

// Port of Signum.Test/LinqProvider/SingleFirstTest.cs. C# → altea idiom:
//   Database.Query<T>()  → table(T)            .Where(...) → .filter(...)
//   .Select(...)         → .map(...)           .ToList()/.ToArray() → await .toArray()
//   .FirstEx(pred?)      → await .first(pred?)  .FirstOrDefault(pred?) → await .firstOrNull(pred?)
//   .SingleEx(pred?)     → await .single(pred?) .SingleOrDefaultEx(pred?) → await .singleOrNull(pred?)
//   new { X = .. }       → { x: .. } (camelCase)  Sex.Male → Sex.Male
// Several tests below project/filter using *collection-level* terminals
// (b.Members.FirstEx()/SingleEx()/… inside a Select) and group-join / DefaultIfEmpty
// / InDB constructs that the current Query<T> API does not yet express; those are
// written in their most natural altea form, marked  and flagged
// with // TODO(api): <gap>.
// Terminals are async (the connector is async-only). Live execution is gated on
// ALTEA_TEST_DB; without it the suite is skipped but still compiles.

describe.skipIf(!hasDb)("SingleFirstTest", () => {
    let isPostgres = false;
    beforeAll(async () => { isPostgres = (await start()).isPostgres; });

    // var bandsCount = Database.Query<BandEntity>().Select(b => new { b.Name, Members = b.Members.Select(a => new { a.Name, a.Sex }).ToString(p => "{0} ({1})".FormatWith(p.Name, p.Sex), "\n") }).ToList();
    // var bands1 = Database.Query<BandEntity>().Select(b => new { b.Name, Member = b.Members.FirstOrDefault()!.Name }).ToList();
    // var bands2 = Database.Query<BandEntity>().Select(b => new { b.Name, Member = b.Members.FirstEx().Name }).ToList();
    // var bands3 = Database.Query<BandEntity>().Select(b => new { b.Name, Member = b.Members.SingleOrDefaultEx()!.Name }).ToList();
    // var bands4 = Database.Query<BandEntity>().Select(b => new { b.Name, Member = b.Members.SingleEx().Name }).ToList();
    // var bands1b = Database.Query<BandEntity>().Select(b => new { b.Name, Member = b.Members.FirstOrDefault(a => a.Sex == Sex.Female)!.Name }).ToList();
    // var bands2b = Database.Query<BandEntity>().Select(b => new { b.Name, Member = b.Members.FirstEx(a => a.Sex == Sex.Female).Name }).ToList();
    // var bands3b = Database.Query<BandEntity>().Select(b => new { b.Name, Member = b.Members.SingleOrDefaultEx(a => a.Sex == Sex.Female)!.Name }).ToList();
    // var bands4b = Database.Query<BandEntity>().Select(b => new { b.Name, Member = b.Members.SingleEx(a => a.Sex == Sex.Female).Name }).ToList();
    test("SelectFirstOrDefault", async () => {
        const bandsCount = await table(BandEntity)
            .map(q(b => ({ name: b.name, members: b.members.map(a => ({ name: a.member.name, sex: a.member.sex })).map(p => p.name + " (" + p.sex + ")").join("\n") })))
            .toArray();
        assert.ok(bandsCount.every(b => typeof b.members === "string"));

        // Collection-level terminals (firstOrNull/first/singleOrNull/single) inside a projection
        // lower to a correlated APPLY (the UniqueRequest feature).
        const bands1 = await table(BandEntity).map(q(b => ({ name: b.name, member: b.members.firstOrNull()!.member.name }))).toArray();
        const bands2 = await table(BandEntity).map(q(b => ({ name: b.name, member: b.members.first().member.name }))).toArray();
        const bands3 = await table(BandEntity).map(q(b => ({ name: b.name, member: b.members.singleOrNull()!.member.name }))).toArray();
        const bands4 = await table(BandEntity).map(q(b => ({ name: b.name, member: b.members.single().member.name }))).toArray();

        const bands1b = await table(BandEntity).map(q(b => ({ name: b.name, member: b.members.firstOrNull(a => a.member.sex == Sex.Female)!.member.name }))).toArray();
        const bands2b = await table(BandEntity).map(q(b => ({ name: b.name, member: b.members.first(a => a.member.sex == Sex.Female).member.name }))).toArray();
        const bands3b = await table(BandEntity).map(q(b => ({ name: b.name, member: b.members.singleOrNull(a => a.member.sex == Sex.Female)!.member.name }))).toArray();
        const bands4b = await table(BandEntity).map(q(b => ({ name: b.name, member: b.members.single(a => a.member.sex == Sex.Female).member.name }))).toArray();
        assert.ok(Array.isArray(bands1) && Array.isArray(bands2) && Array.isArray(bands3) && Array.isArray(bands4));
        assert.ok(Array.isArray(bands1b) && Array.isArray(bands2b) && Array.isArray(bands3b) && Array.isArray(bands4b));
    });

    // Database.Query<BandEntity>().Where(b => b.Members.OrderBy(a => a.Sex).Select(a => a.Sex).FirstEx() == Sex.Male).Select(a => a.Name).ToList();
    test("SelectSingleCellWhere", async () => {
        const list = await table(BandEntity)
            .filter(q(b => b.members.orderBy(a => a.member.sex).map(a => a.member.sex).first() == Sex.Male))
            .map(q(a => a.name))
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // Database.Query<BandEntity>().Select(b => new { FirstName = b.Members.Select(m => m.Name).FirstEx(), FirstOrDefaultName = b.Members.Select(m => m.Name).FirstOrDefault(), SingleName = b.Members.Select(m => m.Name).SingleEx(), SingleOrDefaultName = b.Members.Select(m => m.Name).SingleOrDefaultEx() }).ToList();
    test("SelectSingleCellSingle", async () => {
        const list = await table(BandEntity).map(q(b => ({
            firstName: b.members.map(m => m.member.name).first(),
            firstOrDefaultName: b.members.map(m => m.member.name).firstOrNull(),
            singleName: b.members.map(m => m.member.name).single(),
            singleOrDefaultName: b.members.map(m => m.member.name).singleOrNull(),
        }))).toArray();
        assert.ok(Array.isArray(list));
    });

    // var query = Database.Query<BandEntity>().Select(b => new { b.Members.FirstEx().Name, b.Members.FirstEx().Dead, b.Members.FirstEx().Sex }); query.ToList(); Assert.Equal(1, query.QueryText().CountRepetitions(IsPostgres ? "LATERAL" : "APPLY"));
    test("SelectDoubleSingle", async () => {
        const query = table(BandEntity).map(q(b => ({
            name: b.members.first().member.name,
            dead: b.members.first().member.dead,
            sex: b.members.first().member.sex,
        })));
        await query.toArray();

        // The three .first() member accesses share ONE correlated apply (dedup) — CROSS APPLY on
        // SQL Server, CROSS JOIN LATERAL on Postgres.
        const applyRe = isPostgres ? /CROSS JOIN LATERAL/g : /CROSS APPLY/g;
        assert.equal((query.queryTextForDebug().match(applyRe) ?? []).length, 1);
    });

    // Two DISTINCT firstOrNull predicates, each read for several members (the
    // goodFriend/worstEnemy shape): the shared single-row subquery must dedup PER predicate
    // (one APPLY, not one per member access), while the two DISTINCT predicates stay
    // separate. So the UniqueRequest dedup must produce EXACTLY two OUTER APPLYs — not one
    // (over-dedup: it failed to tell `> 100` from `< 100`) nor four (no dedup). Guards the
    // canonical-signature key against similar-but-different predicates.
    test("SelectTwoDistinctFirstOrDefault", async () => {
        const query = table(AlbumEntity).map(q(a => ({
            longName: a.songs.firstOrNull(s => s.seconds! > 100)!.name,
            longIndex: a.songs.firstOrNull(s => s.seconds! > 100)!.index,
            shortName: a.songs.firstOrNull(s => s.seconds! < 100)!.name,
            shortIndex: a.songs.firstOrNull(s => s.seconds! < 100)!.index,
        })));
        const rows = await query.toArray();
        assert.ok(Array.isArray(rows));

        // One correlated apply per distinct predicate (the two identical predicates dedupe). The
        // OUTER-join-to-a-single-row apply is `OUTER APPLY` on SQL Server, `LEFT JOIN LATERAL` on
        // Postgres.
        const applyRe = isPostgres ? /LEFT JOIN LATERAL/g : /OUTER APPLY/g;
        const applies = (query.queryTextForDebug().match(applyRe) ?? []).length;
        assert.equal(applies, 2, `expected two correlated applies (one per distinct predicate), got ${applies}`);
    });

    // var neasted = (from b in Database.Query<BandEntity>() select b.Members.Select(a => a.Sex).FirstOrDefault()).ToList();
    test("SelecteNestedFirstOrDefault", async () => {
        const neasted = await table(BandEntity)
            .map(q(b => b.members.map(a => a.member.sex).firstOrNull()))
            .toArray();
        assert.ok(Array.isArray(neasted));
    });

    // var neasted = (from b in Database.Query<BandEntity>() select b.Members.Where(a => a.Name.StartsWith("a")).Select(a => (Sex?)a.Sex).FirstOrDefault()).ToList();
    test("SelecteNestedFirstOrDefaultNullify", async () => {
        const neasted = await table(BandEntity)
            .map(q(b => b.members.filter(a => a.member.name.startsWith("a")).map(a => (a.member.sex as Sex | null)).firstOrNull()))
            .toArray();
        assert.ok(Array.isArray(neasted));
    });

    // var result = (from lab in Database.Query<LabelEntity>() join al in Database.Query<AlbumEntity>().DefaultIfEmpty() on lab equals al.Label into g select new { lab.Id, lab.Name, NumExecutions = (int?)g.Count(), LastExecution = (from al2 in Database.Query<AlbumEntity>() where (int?)al2.Id == g.Max(a => (int?)a.Id) select al2.ToLite()).FirstOrDefault() }).ToList();
    test("SelectGroupLast", async () => {
        // Divergence: C#'s left-outer group join (join … DefaultIfEmpty … into g) is written here as
        // an innerJoin + groupBy, so labels with no albums are dropped (altea has no group-join with
        // DefaultIfEmpty). The group aggregates, the correlated-subquery projection and lab.Id all work.
        const result = await table(LabelEntity)
            .innerJoin(
                table(AlbumEntity),
                q(lab => lab),
                q(al => al.label),
                q((lab, al) => ({ lab, al })))
            .groupBy(q(x => ({ id: x.lab.id, name: x.lab.name })), q(x => x.al))
            .map(q(g => ({
                id: g.key.id,
                name: g.key.name,
                numExecutions: (g.elements.length as number | null),
                lastExecution: table(AlbumEntity)
                    .filter(q(al2 => (al2.id as number | null) == g.elements.map(a => (a.id as number | null)).max()))
                    .map(q(al2 => al2.toLite()))
                    .firstOrNull(),
            })))
            .toArray();
        assert.ok(Array.isArray(result));
    });

    // var config = Database.Query<ConfigEntity>().SingleEx();
    test("SelectEmbeddedWithMList", async () => {
        const config = await table(ConfigEntity).single();
        assert.ok(config != null);
    });

    // var firstMembers = Database.Query<BandEntity>().Where(a => a.Members.FirstEx().Name.StartsWith("a")).Select(a => a.Members.FirstEx()).ToList();
    test("FirstInSelectAndWhere", async () => {
        const firstMembers = await table(BandEntity)
            .filter(q(a => a.members.first().member.name.startsWith("a")))
            .map(q(a => a.members.first()))
            .toArray();
        assert.ok(Array.isArray(firstMembers));
    });

    // var michael = Database.Query<ArtistEntity>().FirstEx().ToLite(); Database.Query<BandEntity>().Select(a => new { a.Id, Count = a.Members.Where(m => m.Sex == michael.InDB(a => a.Sex)).Count(), Any = a.Members.Where(m => m.Sex == michael.InDB(a => a.Sex)).Any(a => a.Name.StartsWith("a")) }).ToList();
    test("DoubleUniqueExpansionWithInDB", async () => {
        const michael = (await table(ArtistEntity).first()).toLite();

        // michael.inDB(selector) expands to a correlated single-row subquery (the InDB bridge);
        // used inside a collection filter whose count()/some() lowers to a correlated APPLY.
        const result = await table(BandEntity)
            .map(q(a => ({
                id: a.id,
                count: a.members.filter(m => m.member.sex == michael.inDB(q(x => x.sex))).length,
                any: a.members.filter(m => m.member.sex == michael.inDB(q(x => x.sex))).some(a => a.member.name.startsWith("a")),
            })))
            .toArray();
        assert.ok(Array.isArray(result));
        assert.ok(michael != null);
    });
});
