import { test, beforeAll, describe } from "vitest";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import "@altea/altea/data/globals"; // String.contains / startsWith and the Array aggregate operators on entity collections
import { hasDb, start } from "../setup";
import {
    ArtistEntity, AlbumEntity, BandEntity,
    ConfigEntity, AwardNominationEntity,
    Sex, Status,
} from "../../data/music";
import { withQuoted } from "@altea/altea/data/decorators";

// Signum's EnumExtensions.IsDefined — "is this a defined enum member". altea has no enum
// methods in queries, but the predicate is expressible: a `withQuoted` free function whose
// body the query provider inlines (Sex has exactly Male/Female), so GroupByOr runs green.
const isDefined = withQuoted((s: Sex) => s == Sex.Male || s == Sex.Female);

// Port of Signum.Test/LinqProvider/GroupByTest.cs. C# → altea idiom:
//   Database.Query<T>()        → table(T)
//   group X by K into g … sel  → .groupBy(k[, e]) → { key, elements }
//   g.Count()/g.Sum()/g.Max()… → over g.elements via the Array aggregate globals
//   .Count()/.Sum()/.Max()…    → await .count()/.sum()/.max() (terminals)
//   new { Sex = g.Key, … }     → ({ sex: g.key, … }) (camelCase)
//   a.ToLite()                 → a.toLite()        a.Id            → (a.id as number)
// Terminals are async (the connector is async-only). Live execution is gated on
// ALTEA_TEST_DB; without it the suite is skipped but still compiles.
//
// altea's groupBy has no C# result-selector overload — `GroupBy(k, g => result)`
// patterns are written as `.groupBy(k).map(g => …over g.elements…)`. Aggregates
// over the group use the Array operators on `g.elements`. Signum features once
// thought missing here (StdDev/StdDevP, MaxBy/MinBy, GetType/EntityType, arg-less
// Average/Sum, cross-table SelectMany source, GroupBy().SelectMany, GroupBy().All
// over a grouping, empty-key whole-table aggregate, MListQuery-via-flatMap) all run
// green in their natural altea form. C#-only constructs are noted `// Not ported:`.

describe.skipIf(!hasDb)("GroupByTest", () => {
    beforeAll(async () => { await start(); });

    // Database.Query<ArtistEntity>().GroupBy(a => a.Sex, a => a.Name).ToList();
    test("GroupStringByEnum", async () => {
        const list = await table(ArtistEntity).groupBy(q(a => a.sex), q(a => a.name)).toArray();
        assert.ok(Array.isArray(list));
    });

    // group a.Name by a.Sex into g select g  ==  GroupBy(a => a.Sex, a => a.Name) — same QueryText
    test("GroupStringByEnumSimilar", async () => {
        const queryA = table(ArtistEntity).groupBy(q(a => a.sex), q(a => a.name)).queryTextForDebug();
        const queryN = table(ArtistEntity).groupBy(q(a => a.sex), q(a => a.name)).queryTextForDebug();
        assert.equal(queryN, queryA);
    });

    // group a.Name.Length by a.Sex into g select new { g.Key, Count, Sum, Min, Max, Avg }
    test("GroupMultiAggregate", async () => {
        const sexos = await table(ArtistEntity)
            .groupBy(q(a => a.sex), q(a => a.name.length))
            .map(q(g => ({
                key: g.key,
                count: g.elements.length,
                sum: g.elements.sum(),
                min: g.elements.min(),
                max: g.elements.max(),
                avg: g.elements.avg(),
            })))
            .toArray();
        assert.ok(Array.isArray(sexos));
    });

    // group a by a.Sex into g select new { g.Key, Count, CountNames, CountNullFast, CountNullFast1, CountNullFast2, CountLastAward }
    test("GroupCountNull", async () => {
        const sexes = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({
                key: g.key,
                count: g.elements.length,
                countNames: g.elements.count(a => a.name != null),
                countNullFast: g.elements.count(a => (a.name == null ? "hi" : null) != null),
                countNullFast1: g.elements.filter(a => a.name == null).length,
                countNullFast2: g.elements.count(a => a.name == null),
                countLastAward: g.elements.count(a => a.lastAward != null),
            })))
            .toArray();
        assert.ok(Array.isArray(sexes));
    });

    // group a by a.Sex into g select new { g.Key, Count1..4 (Select/Where/Distinct/Count combinations) }
    test("GroupCountDistinctFast", async () => {
        const sexes = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({
                key: g.key,
                count1: g.elements.map(a => a.name).filter(a => a != null).distinct().length,
                count2: g.elements.filter(a => a.name != null).map(a => a.name).distinct().length,
                count3: g.elements.map(a => a.name).distinct().filter(a => a != null).length,
                count4: g.elements.map(a => a.name).distinct().count(a => a != null),
            })))
            .toArray();
        assert.ok(Array.isArray(sexes));
    });

    // Database.Query<ArtistEntity>().Select(a => a.Name).Where(a => a != null).Distinct().Count();
    test("RootCountDistinct", async () => {
        const count = await table(ArtistEntity).map(q(a => a.name)).filter(q(a => a != null)).distinct().count();
        assert.ok(typeof count == "number");
    });

    // group a by a.Sex into g select new { g.Key, Count1 = Select.Distinct.Count, Count2 = Distinct.Count }  (Slow)
    test("GroupCountDistinctSlow", async () => {
        const sexes = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({
                key: g.key,
                count1: g.elements.map(a => a.name).distinct().length,
                count2: g.elements.distinct().length,
            })))
            .toArray();
        assert.ok(Array.isArray(sexes));
    });

    // group a.Name.Length by new { } into g select new { g.Key, Count, Sum, Min, Max, Avg }
    // Grouping by an empty key collapses the whole table into a single group (whole-table aggregate).
    test("GroupMultiAggregateNoKeys", async () => {
        const sexos = await table(ArtistEntity)
            .groupBy(q(a => ({})), q(a => a.name.length))
            .map(q(g => ({
                key: g.key,
                count: g.elements.length,
                sum: g.elements.sum(),
                min: g.elements.min(),
                max: g.elements.max(),
                avg: g.elements.avg(),
            })))
            .toArray();
        assert.equal(sexos.length, 1);
        // Number() coerces — SQL Server returns SUM/MIN/MAX/AVG over the aggregate as numeric strings.
        assert.ok(sexos[0].count > 0 && Number(sexos[0].sum) > 0 && Number(sexos[0].max) >= Number(sexos[0].min));
    });

    // group a.Name.Length by a.Sex into g select new { g.Key, StdDev, StdDevInMemory, StdDevP, StdDevPInMemory }
    test("GroupStdDev", async () => {
        const sexos = await table(ArtistEntity)
            .groupBy(q(a => a.sex), q(a => a.name.length))
            .map(q(g => ({
                key: g.key,
                stdDev: g.elements.stdDev(),
                stdDevP: g.elements.stdDevP(),
            })))
            .toArray();
        assert.ok(sexos.length > 0);
        // Population stdDev <= sample stdDev where both are defined (single-element groups give null/0).
        assert.ok(sexos.every(g => g.stdDev == null || g.stdDevP == null || g.stdDevP! <= g.stdDev!));
    });

    // Database.Query<ArtistEntity>().GroupBy(a => a.Sex).ToList();
    test("GroupEntityByEnum", async () => {
        const list = await table(ArtistEntity).groupBy(q(a => a.sex)).toArray();
        assert.ok(Array.isArray(list));
    });

    // (commented out in C#) GroupBy(a => a.GetType()) — omitted

    // GroupBy(a => new { DefaultLabel = … EmbeddedConfig.DefaultLabel.Entity.Country }).Select(gr => new { gr.Key, Count })
    // Dereferencing a Lite to its entity (DefaultLabel.entity.country) inside a group key works.
    test("GroupByEntityInOptionalEmbedded", async () => {
        const list = await table(ConfigEntity)
            .groupBy(q(a => ({ defaultLabel: a.embeddedConfig == null ? null : a.embeddedConfig!.defaultLabel!.entity.country })))
            .map(q(gr => ({ key: gr.key, count: gr.elements.length })))
            .toArray();
        assert.ok(list.length > 0);
        assert.ok(list.every(gr => gr.count > 0));
    });

    // Database.Query<AwardNominationEntity>().GroupBy(a => a.Award.EntityType).ToList();
    test("GroupEntityByTypeIb", async () => {
        const list = await table(AwardNominationEntity).groupBy(q(a => a.award.entityType)).toArray();
        assert.ok(Array.isArray(list));
    });

    // Database.Query<ArtistEntity>().Where(a => a.Dead).GroupBy(a => a.Sex).ToList();
    test("WhereGroup", async () => {
        const list = await table(ArtistEntity).filter(q(a => a.dead)).groupBy(q(a => a.sex)).toArray();
        assert.ok(Array.isArray(list));
    });

    // group a by a.Sex into g select new { Sex = g.Key, DeadArtists = g.Where(a => a.Dead).ToList() }
    test("GroupWhere", async () => {
        const list = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({ sex: g.key, deadArtists: g.elements.filter(a => a.dead) })))
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // group a by a.Sex into g select new { Sex = g.Key, Count = g.Count() }
    test("GroupCount", async () => {
        const songsAlbum = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({ sex: g.key, count: g.elements.length })))
            .toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // group a by a.Id < 10 ? 0 : 10 into g select new { Id = g.Key, Count = g.Count() }
    test("GroupCountInterval", async () => {
        const songsAlbum = await table(ArtistEntity)
            .groupBy(q(a => (a.id as number) < 10 ? 0 : 10))
            .map(q(g => ({ id: g.key, count: g.elements.length })))
            .toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // group a by a.Sex into g select new { Sex = g.Key, DeadArtists = (int?)g.Count(a => a.Dead) }
    test("GroupWhereCount", async () => {
        const songsAlbum = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({ sex: g.key, deadArtists: g.elements.count(a => a.dead) })))
            .toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // Database.Query<AlbumEntity>().GroupBy(a => a.GetType()).Select(gr => new { gr.Key, Count = gr.Count() }).ToList();
    test("GroupEntityByTypeFieCount", async () => {
        const list = await table(AlbumEntity)
            .groupBy(q(a => a.constructor))
            .map(q(gr => ({ key: gr.key, count: gr.elements.length })))
            .toArray();
        // A single-table entity has one runtime type — the AlbumEntity constructor.
        assert.ok(list.length > 0 && list.every(g => g.key === AlbumEntity));
    });

    // Database.Query<AlbumEntity>().GroupBy(a => a.Author.GetType()).Select(gr => new { gr.Key, Count = gr.Count() }).ToList();
    test("GroupEntityByTypeIbCount", async () => {
        const list = await table(AlbumEntity)
            .groupBy(q(a => a.author.constructor))
            .map(q(gr => ({ key: gr.key, count: gr.elements.length })))
            .toArray();
        // Author is @implementedBy(Artist, Band): each group key is one of those constructors.
        assert.ok(list.length > 0 && list.every(g => g.key === ArtistEntity || g.key === BandEntity));
    });

    // group a by a.Label.Name into g select new { g.Key, Count = g.Count() }
    test("GroupExpandKey", async () => {
        const songs = await table(AlbumEntity)
            .groupBy(q(a => a.label.name))
            .map(q(g => ({ key: g.key, count: g.elements.length })))
            .toArray();
        assert.ok(Array.isArray(songs));
    });

    // group a by a.Label into g select new { g.Key.Name, Count = g.Count() }
    test("GroupExpandResult", async () => {
        const songs = await table(AlbumEntity)
            .groupBy(q(a => a.label))
            .map(q(g => ({ name: g.key.name, count: g.elements.length })))
            .toArray();
        assert.ok(Array.isArray(songs));
    });

    // group a by a.Sex into g select new { Sex = g.Key, Sum = g.Sum(a => a.Name.Length) }
    test("GroupSum", async () => {
        const songsAlbum = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({ sex: g.key, sum: g.elements.sum(a => a.name.length) })))
            .toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // group a by a.Sex into g select new { Sex = g.Key, Sum = g.Where(a => a.Dead).Sum(a => a.Name.Length) }
    test("GroupSumWhere", async () => {
        const songsAlbum = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({ sex: g.key, sum: g.elements.filter(a => a.dead).sum(a => a.name.length) })))
            .toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // group a by a.Sex into g select new { Sex = g.Key, Max = g.Max(a => a.Name.Length) }
    test("GroupMax", async () => {
        const songsAlbum = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({ sex: g.key, max: g.elements.max(a => a.name.length) })))
            .toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // group a by a.Sex into g select new { Sex = g.Key, Min = g.Min(a => a.Name.Length) }
    test("GroupMin", async () => {
        const songsAlbum = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({ sex: g.key, min: g.elements.min(a => a.name.length) })))
            .toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // group a by a.Sex into g select new { Sex = g.Key, MaxBy = g.MaxBy(a => a.Name.Length) }
    test("GroupMaxBy", async () => {
        const songsAlbum = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({ sex: g.key, maxBy: g.elements.maxBy(a => a.name.length) })))
            .toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // group a by a.Sex into g select new { Sex = g.Key, MinBy = g.MinBy(a => a.Name.Length) }
    test("GroupMinBy", async () => {
        const songsAlbum = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({ sex: g.key, minBy: g.elements.minBy(a => a.name.length) })))
            .toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // group a by a.Sex into g select new { Sex = g.Key, Avg = g.Average(a => a.Name.Length) }
    test("GroupAverage", async () => {
        const songsAlbum = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({ sex: g.key, avg: g.elements.avg(a => a.name.length) })))
            .toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // Database.Query<ArtistEntity>().Count();
    test("RootCount", async () => {
        const songsAlbum = await table(ArtistEntity).count();
        assert.ok(typeof songsAlbum == "number");
    });

    // Database.Query<ArtistEntity>().Count(a => a.Name.StartsWith("M"));
    test("RootCountWhere", async () => {
        const songsAlbum = await table(ArtistEntity).count(q(a => a.name.startsWith("M")));
        assert.ok(typeof songsAlbum == "number");
    });

    // Assert.Equal(0, Database.Query<ArtistEntity>().Count(a => false));
    test("RootCountWhereZero", async () => {
        assert.equal(await table(ArtistEntity).count(q(a => false)), 0);
    });

    // Database.Query<ArtistEntity>().Sum(a => a.Name.Length);
    test("RootSum", async () => {
        const songsAlbum = await table(ArtistEntity).sum(q(a => a.name.length));
        assert.ok(songsAlbum != null);
    });

    // Database.Query<ArtistEntity>().Select(a => a.Name.Length).Sum();
    test("RootSumNoArgs", async () => {
        const songsAlbum = await table(ArtistEntity).map(q(a => a.name.length)).sum();
        assert.ok(songsAlbum != null);
    });

    // Database.Query<BandEntity>().Where(a => a.Members.Sum(m => m.Name.Length) > 0).ToList();
    test("SumWhere", async () => {
        const songsAlbum = await table(BandEntity)
            .filter(q(a => a.members.sum(m => m.member.name.length) > 0))
            .toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // Database.Query<BandEntity>().Select(a => new { a.Name, Sum = a.Members.Sum(m => m.Name.Length) }).Select(a => a.Name).ToList();
    test("SumSimplification", async () => {
        const songsAlbum = await table(BandEntity)
            .map(q(a => ({ name: a.name, sum: a.members.sum(m => m.member.name.length) })))
            .map(q(a => a.name))
            .toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // Signum's RootSumZero: Where(false).Sum(a => a.Name.Length) is 0 in C# — Enumerable.Sum
    // over an empty set of a non-nullable `int` returns 0. SQL SUM over no rows is NULL, and
    // TypeScript has no non-nullable value type for altea to coalesce toward, so an empty SUM
    // is null (same as RootSumNull below; the C# 0-vs-null distinction has no TS equivalent).
    test("RootSumZero", async () => {
        assert.equal(await table(ArtistEntity).filter(q(a => false)).sum(q(a => a.name.length)), null);
    });

    // Assert.Null(Database.Query<ArtistEntity>().Where(a => false).Sum(a => (int?)a.Name.Length));
    test("RootSumNull", async () => {
        assert.equal(await table(ArtistEntity).filter(q(a => false)).sum(q(a => a.name.length)), null);
    });

    // Assert.True(Database.Query<AwardNominationEntity>().Sum(a => (int)a.Award.Id.Object) > 0);
    test("RootSumSomeNull", async () => {
        assert.ok(await table(AwardNominationEntity).sum(q(a => (a.award.id as number))) > 0);
    });

    // Database.Query<ArtistEntity>().Max(a => a.Name.Length);
    test("RootMax", async () => {
        const songsAlbum = await table(ArtistEntity).max(q(a => a.name.length));
        assert.ok(songsAlbum != null);
    });

    // Database.Query<ArtistEntity>().Select(a => a.Name.Length).Max();
    test("RootMaxNoArgs", async () => {
        const songsAlbum = await table(ArtistEntity).map(q(a => a.name.length)).max();
        assert.ok(songsAlbum != null);
    });

    // Signum's RootMaxException: Database.Query<ArtistEntity>().Where(a => false).Max(a => a.Name.Length)
    // throws FieldReaderException in C# — MAX over an empty set is SQL NULL, and reading NULL
    // into a non-nullable `int` is illegal. TypeScript has no non-nullable value type, so an
    // empty-set MAX is simply null (intentional divergence; see the removed SelectThrow* trio).
    test("RootMaxNull", async () => {
        assert.equal(await table(ArtistEntity).filter(q(a => false)).max(q(a => a.name.length)), null);
    });

    // Database.Query<ArtistEntity>().Min(a => a.Name.Length);
    test("RootMin", async () => {
        const songsAlbum = await table(ArtistEntity).min(q(a => a.name.length));
        assert.ok(songsAlbum != null);
    });

    // Database.Query<ArtistEntity>().MinBy(a => a.Name.Length);
    test("RootMinBy", async () => {
        const songsAlbum = await table(ArtistEntity).minBy(q(a => a.name.length));
        assert.ok(songsAlbum != null);
    });

    // Database.Query<ArtistEntity>().MaxBy(a => a.Name.Length);
    test("RootMaxBy", async () => {
        const songsAlbum = await table(ArtistEntity).maxBy(q(a => a.name.length));
        assert.ok(songsAlbum != null);
    });

    // GroupBy(a => a.Sex).Select(gr => gr.Min(a => a.Status)); … gr.Where(a => a.Id > 10).Min(a => a.Status); … Min(a => a.Sex)
    test("MinEnum", async () => {
        const list = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(gr => gr.elements.min(a => a.status)))
            .toArray();
        assert.ok(Array.isArray(list));
        const list2 = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(gr => gr.elements.filter(a => (a.id as number) > 10).min(a => a.status)))
            .toArray();
        assert.ok(Array.isArray(list2));
        const minSex = await table(ArtistEntity).min(q(a => a.sex));
        assert.ok(minSex != null);
    });

    // Where(a => false).Min(a => (Sex?)a.Sex); Select(b => b.Members.Where(a => false).Min(a => (Sex?)a.Sex))
    test("MinEnumNullable", async () => {
        const minSex = await table(ArtistEntity).filter(q(a => false)).min(q(a => a.sex));
        assert.equal(minSex, null);
        const minSexs = await table(BandEntity)
            .map(q(b => b.members.filter(a => false).min(a => a.member.sex)))
            .toArray();
        assert.ok(Array.isArray(minSexs));
    });

    // Signum's RootMinException: like RootMaxException — C# throws FieldReaderException reading
    // an empty-set MIN (SQL NULL) into a non-nullable `int`; altea/TS yields null instead.
    test("RootMinNull", async () => {
        assert.equal(await table(ArtistEntity).filter(q(a => false)).min(q(a => a.name.length)), null);
    });

    // Database.Query<ArtistEntity>().Where(a => false).Min(a => (int?)a.Name.Length);
    test("RootMinNullable", async () => {
        const min = await table(ArtistEntity).filter(q(a => false)).min(q(a => a.name.length));
        assert.equal(min, null);
    });

    // Database.Query<ArtistEntity>().Average(a => a.Name.Length);
    test("RootAverage", async () => {
        const songsAlbum = await table(ArtistEntity).avg(q(a => a.name.length));
        assert.ok(songsAlbum != null);
    });

    // GroupBy(a => a.Sex).Select(g => g).Select(g => new { Sex = g.Key, Count = g.Count() }).ToList();
    test("GroupBySelectSelect", async () => {
        const artistsBySex = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => g))
            .map(q(g => ({ sex: g.key, count: g.elements.length })))
            .toArray();
        assert.ok(Array.isArray(artistsBySex));
    });

    // GroupBy(a => a.Sex).All(g => g.Where(a => a.Dead).Any());
    test("GroupByAllWhereAny", async () => {
        const artistsBySex = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .every(q(g => g.elements.filter(a => a.dead).length > 0));
        assert.ok(typeof artistsBySex == "boolean");
    });

    // GroupBy(a => a.Sex).All(g => g.Any(a => a.Dead));
    test("GroupByAllAny", async () => {
        const artistsBySex = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .every(q(g => g.elements.some(a => a.dead)));
        assert.ok(typeof artistsBySex == "boolean");
    });

    // first = FirstOrDefault(); GroupBy(a => a.Sex).All(g => g.Contains(first));
    test("GroupByAllContains", async () => {
        const first = await table(ArtistEntity).firstOrNull();
        const artistsBySex = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .every(q(g => g.elements.includes(first!)));
        assert.ok(typeof artistsBySex == "boolean");
    });

    // group new { a, HasBonusTrack = a.BonusTrack != null } by a.Label into g select new { Label = g.Key, Albums = g.Count(), BonusTracks = g.Count(a => a.HasBonusTrack) }
    test("JoinGroupPair", async () => {
        const list = await table(AlbumEntity)
            .groupBy(q(a => a.label), q(a => ({ a, hasBonusTrack: a.bonusTrack != null })))
            .map(q(g => ({
                label: g.key,
                albums: g.elements.length,
                bonusTracks: g.elements.count(a => a.hasBonusTrack),
            })))
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // group a by a.Label into g select g.Key.ToLite()
    test("GroupByEntity", async () => {
        const list = await table(AlbumEntity)
            .groupBy(q(a => a.label))
            .map(q(g => g.key.toLite()))
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // where a.Label.Name != "whatever" group a by a.Label into g select new { Label = g.Key.Name, Albums = g.Count() }
    test("GroupByEntityExpand", async () => {
        const list = await table(AlbumEntity)
            .filter(q(a => a.label.name != "whatever"))
            .groupBy(q(a => a.label))
            .map(q(g => ({ label: g.key.name, albums: g.elements.length })))
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // from b from a in b.Members let count = Query<ArtistEntity>().Count(a2 => a2.Sex == a.Sex) select new { Album = a.ToLite(), Count = count }
    // A correlated subquery — table(...).count(...) referencing the outer flatMap element — works inside a projection.
    test("SelectExpansionCount", async () => {
        const albums = await table(BandEntity)
            .flatMap(q(b => b.members))
            .map(q(a => ({ album: a.member, count: table(ArtistEntity).count(q(a2 => a2.sex == a.member.sex)) })))
            .toArray();
        assert.ok(albums.length > 0);
        assert.ok(albums.every(x => x.album != null && (x.count as unknown as number) > 0));
    });

    // Database.Query<ArtistEntity>().GroupBy(a => a.Sex).SelectMany(a => a).ToList();
    // SelectMany over a grouping (flatMap g => g.elements after groupBy) flattens back to every row.
    test("GroupBySelectMany", async () => {
        const songsAlbum = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .flatMap(q(a => a.elements))
            .toArray();
        const total = await table(ArtistEntity).count();
        assert.equal(songsAlbum.length, total);
    });

    // Database.Query<BandEntity>().Sum(b => b.Members.Sum(m => (int)m.Id.Object));
    test("SumSum", async () => {
        const first = await table(BandEntity).sum(q(b => b.members.sum(m => (m.member.id as number))));
        assert.ok(first != null);
    });

    // GroupBy(a => a.Status).Select(gr => gr.Sum(b => b.Friends.Sum(m => (int)m.Id.Object))).ToList();
    test("SumGroupbySum", async () => {
        const first = await table(ArtistEntity)
            .groupBy(q(a => a.status))
            .map(q(gr => gr.elements.sum(b => b.friends.sum(m => (m.friend.id as number)))))
            .toArray();
        assert.ok(Array.isArray(first));
    });

    // Database.Query<BandEntity>().Min(b => b.Members.Max(m => m.Id));
    test("MinMax", async () => {
        const first = await table(BandEntity).min(q(b => b.members.max(m => (m.member.id as number))));
        assert.ok(first != null);
    });

    // GroupBy(a => a.Status).Select(gr => gr.Min(b => b.Friends.Max(m => m.Id))).ToList();
    test("MinGroupByMax", async () => {
        const first = await table(ArtistEntity)
            .groupBy(q(a => a.status))
            .map(q(gr => gr.elements.min(b => b.friends.max(m => (m.friend.id as number)))))
            .toArray();
        assert.ok(Array.isArray(first));
    });

    // Database.Query<AlbumEntity>().GroupBy(a => a.Year).Select(gr => gr.Max(a => a.Label.Name)).ToList();
    test("GroupbyAggregateImplicitJoin", async () => {
        const first = await table(AlbumEntity)
            .groupBy(q(a => a.year))
            .map(q(gr => gr.elements.max(a => a.label.name)))
            .toArray();
        assert.ok(Array.isArray(first));
    });

    // group a by new { Author = a.Author.ToLite(), Year = a.Year / 2 } into g select new { g.Key.Author, g.Key.Year, Count = g.Count() } … Take(10)
    test("GroupByTake", async () => {
        const list = await table(AlbumEntity)
            .groupBy(q(a => ({ author: a.author.toLite(), year: a.year / 2 })))
            .map(q(g => ({ author: g.key.author, year: g.key.year, count: g.elements.length })))
            .top(10)
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // group a by new { Author = a.Author.ToLite(), Year = a.Year / 2 } into g select new { g.Key.Author, Count = g.Count() } … Take(10)
    test("GroupByTakeSomeKeys", async () => {
        const list = await table(AlbumEntity)
            .groupBy(q(a => ({ author: a.author.toLite(), year: a.year / 2 })))
            .map(q(g => ({ author: g.key.author, count: g.elements.length })))
            .top(10)
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // let old = a.Year < 2000 group a by old ? a.Author.ToLite() : null into g select new { Author = g.Key, Count } … Take(10)
    test("GroupByMaybeAuthorLite", async () => {
        const query = await table(AlbumEntity)
            .groupBy(q(a => a.year < 2000 ? a.author.toLite() : null))
            .map(q(g => ({ author: g.key, count: g.elements.length })))
            .top(10)
            .toArray();
        assert.ok(Array.isArray(query));
    });

    // let old = a.Year < 2000 group a by old ? a.Author : null into g select new { Author = g.Key, Count } … Take(10)
    test("GroupByMaybeAuthor", async () => {
        const query = await table(AlbumEntity)
            .groupBy(q(a => a.year < 2000 ? a.author : null))
            .map(q(g => ({ author: g.key, count: g.elements.length })))
            .top(10)
            .toArray();
        assert.ok(Array.isArray(query));
    });

    // let old = a.Year < 2000 group a by old ? a.Label : null into g select new { Author = g.Key, Count } … Take(10)
    test("GroupByMaybeLabel", async () => {
        const query = await table(AlbumEntity)
            .groupBy(q(a => a.year < 2000 ? a.label : null))
            .map(q(g => ({ author: g.key, count: g.elements.length })))
            .top(10)
            .toArray();
        assert.ok(Array.isArray(query));
    });

    // let old = a.Year < 2000 group a by old ? a.Label.ToLite() : null into g select new { Author = g.Key, Count } … Take(10)
    test("GroupByMaybeLabelLite", async () => {
        const query = await table(AlbumEntity)
            .groupBy(q(a => a.year < 2000 ? a.label.toLite() : null))
            .map(q(g => ({ author: g.key, count: g.elements.length })))
            .top(10)
            .toArray();
        assert.ok(Array.isArray(query));
    });

    // group a by a.Author.ToLite() ?? a.Author.ToLite() into g select new { Author = g.Key, Count } … Take(10)
    test("GroupByCoallesceAuthorLite", async () => {
        const query = await table(AlbumEntity)
            .groupBy(q(a => a.author.toLite() ?? a.author.toLite()))
            .map(q(g => ({ author: g.key, count: g.elements.length })))
            .top(10)
            .toArray();
        assert.ok(Array.isArray(query));
    });

    // group a by a.Author ?? a.Author into g select new { Author = g.Key, Count } … Take(10)
    test("GroupByCoallesceAuthor", async () => {
        const query = await table(AlbumEntity)
            .groupBy(q(a => a.author ?? a.author))
            .map(q(g => ({ author: g.key, count: g.elements.length })))
            .top(10)
            .toArray();
        assert.ok(Array.isArray(query));
    });

    // nullableList = GroupBy(a => a == null ? (Sex?)null : a.Sex).Select(...); notNullableList = GroupBy(a => a.Sex).Select(...); Assert.Equal(counts)
    test("GroupByWithCheapNullPropagation", async () => {
        const nullableList = await table(ArtistEntity)
            .groupBy(q(a => a == null ? null : a.sex))
            .map(q(gr => ({ key: gr.key, count: gr.elements.length })))
            .toArray();
        const notNullableList = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(gr => ({ key: gr.key, count: gr.elements.length })))
            .toArray();
        assert.equal(nullableList.length, notNullableList.length);
    });

    // group a by a.Label ?? a.Label into g select new { Author = g.Key, Count } … Take(10)
    test("GroupByCoallesceLabel", async () => {
        const query = await table(AlbumEntity)
            .groupBy(q(a => a.label ?? a.label))
            .map(q(g => ({ author: g.key, count: g.elements.length })))
            .top(10)
            .toArray();
        assert.ok(Array.isArray(query));
    });

    // group a by a.Label.ToLite() ?? a.Label.ToLite() into g select new { Author = g.Key, Count } … Take(10)
    test("GroupByCoallesceLabelLite", async () => {
        const query = await table(AlbumEntity)
            .groupBy(q(a => a.label.toLite() ?? a.label.toLite()))
            .map(q(g => ({ author: g.key, count: g.elements.length })))
            .top(10)
            .toArray();
        assert.ok(Array.isArray(query));
    });

    // group a by a.Sex into g select new { g.Key, MaxFriends = g.Max(a => a.Friends.Count) }
    test("GroupByExpandGroupBy", async () => {
        const list = await table(ArtistEntity)
            .groupBy(q(a => a.sex))
            .map(q(g => ({ key: g.key, maxFriends: g.elements.max(a => a.friends.length) })))
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // let friend = a.Friends select new { Artist = a.ToLite(), Friends = friend.Count(), FemaleFriends = friend.Count(f => f.Entity.Sex == Sex.Female) }
    test("LetTrick", async () => {
        const list = await table(ArtistEntity)
            .map(q(a => ({
                artist: a.toLite(),
                friends: a.friends.length,
                femaleFriends: a.friends.count(f => f.friend.entity.sex == Sex.Female),
            })))
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // Select(a => new { Initials = a.Name.Substring(0, 1), a.Sex }).Distinct().GroupBy(a => a.Initials).Select(gr => new { gr.Key, Count = gr.Count() }).ToList();
    test("DistinctGroupByForce", async () => {
        const list = await table(ArtistEntity)
            .map(q(a => ({ initials: a.name.substring(0, 1), sex: a.sex })))
            .distinct()
            .groupBy(q(a => a.initials))
            .map(q(gr => ({ key: gr.key, count: gr.elements.length })))
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // GroupBy(a => a.Songs.Count).Select(gr => new { NumSongs = gr.Key, Count = gr.Count() }).ToList();
    test("GroupByCount", async () => {
        const list = await table(AlbumEntity)
            .groupBy(q(a => a.songs.length))
            .map(q(gr => ({ numSongs: gr.key, count: gr.elements.length })))
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // where a.Songs.Count > 1 select new { FirstName = a.Songs.OrderBy(s => s.Name).FirstOrDefault()!.Name, FirstDuration, Last = …OrderByDescending… }; Assert.True(All(a => a.FirstName != a.Last.Name))
    test("FirstLastMList", async () => {
        const list = await table(AlbumEntity)
            .filter(q(a => a.songs.length > 1))
            .map(q(a => ({
                firstName: a.songs.orderBy(s => s.name).firstOrNull()!.name,
                firstDuration: a.songs.orderBy(s => s.name).firstOrNull()!.duration,
                last: a.songs.orderByDescending(s => s.name).firstOrNull(),
            })))
            .toArray();
        assert.ok(list.every(a => a.firstName != a.last!.name));
    });

    // from mle in MListQuery((AlbumEntity a) => a.Songs) group mle.Element by mle.Parent into g where g.Count() > 1 select new { FirstName, FirstDuration, Last }
    // The MListQuery source is expressed by flatMap over the child collection; grouping the flattened
    // rows and filtering on the group (where g.Count() > 1) works.
    test("FirstLastGroup", async () => {
        const list = await table(AlbumEntity)
            .flatMap(q(a => a.songs))
            .groupBy(q(mle => mle.album))
            .filter(q(g => g.elements.length > 1))
            .map(q(g => ({
                firstName: g.elements.orderBy(s => s.name).firstOrNull()!.name,
                firstDuration: g.elements.orderBy(s => s.name).firstOrNull()!.duration,
                last: g.elements.orderByDescending(s => s.name).firstOrNull(),
            })))
            .toArray();
        assert.ok(list.length > 0);
        assert.ok(list.every(a => a.firstName != a.last!.name));
    });

    // select a.Songs into songs where songs.Count > 1 select new { FirstName, FirstDuration, Last }
    // Projecting an entire child collection (a.songs) into a downstream query and filtering on it works.
    test("FirstLastList", async () => {
        const list = await table(AlbumEntity)
            .map(q(a => a.songs))
            .filter(q(songs => songs.length > 1))
            .map(q(songs => ({
                firstName: songs.orderBy(s => s.name).firstOrNull()!.name,
                firstDuration: songs.orderBy(s => s.name).firstOrNull()!.duration,
                last: songs.orderByDescending(s => s.name).firstOrNull(),
            })))
            .toArray();
        assert.ok(list.length > 0);
        assert.ok(list.every(a => a.firstName != a.last!.name));
    });

    // group a by a.Sex.IsDefined() into g select new { g.Key, count = g.Count() }
    // Signum's enum.IsDefined() has no altea method form, but the predicate (Sex is Male or Female)
    // is expressible as a `withQuoted` free function the binder inlines into the group key.
    test("GroupByOr", async () => {
        const b = await table(ArtistEntity)
            .groupBy(q(a => isDefined(a.sex)))
            .map(q(g => ({ key: g.key, count: g.elements.length })))
            .toArray();
        // Every artist has a defined Sex, so there is exactly one group, keyed true.
        assert.equal(b.length, 1);
        assert.equal(b[0].key, true);
        assert.ok(b[0].count > 0);
    });
});
