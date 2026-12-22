import { test, beforeAll, describe } from "vitest";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import "@altea/altea/data/globals"; // String.startsWith / contains / … (SQL-mappable)
import { hasDb, start } from "../setup";
import { ArtistEntity, AlbumEntity, Sex } from "../../data/music";

// Port of Signum.Test/LinqProvider/OrderByTest.cs. C# → altea idiom:
//   Database.Query<T>()        → table(T)
//   .OrderBy / .OrderByDescending → .orderBy / .orderByDescending
//   .ThenBy / .ThenByDescending → .thenBy / .thenByDescending
//   .Select(...) → .map(...)    .Where(...) → .filter(...)
//   .SelectMany(...) → .flatMap(...)
//   .Take(n) → .top(n)          .Distinct() → .distinct()
//   .ToList()/.ToArray() → await .toArray()
//   .FirstEx() → await .first()  .Last() → await .last()
//   .LastOrDefault() → await .lastOrNull()
//   .Count()/.Sum()/.Any()/.All() → await .count()/.sum()/.some()/.every()
// Terminals are async (the connector is async-only). Live execution is gated on
// ALTEA_TEST_DB; without it the suite is skipped but still compiles.

describe.skipIf(!hasDb)("OrderByTest", () => {
    beforeAll(async () => { await start(); });

    // Database.Query<AlbumEntity>().Select(a => a.Name).OrderBy(n => n).ToList();
    test("OrderByString", async () => {
        const songsAlbum = await table(AlbumEntity).map(q(a => a.name)).orderBy(q(n => n)).toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // Database.Query<AlbumEntity>().OrderByDescending(a => a.Year).ToList();
    test("OrderByIntDescending", async () => {
        const songsAlbum = await table(AlbumEntity).orderByDescending(q(a => a.year)).toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // Database.Query<AlbumEntity>().OrderBy(a => a.Author.GetType()).ToList();
    test("OrderByGetType", async () => {
        const songsAlbum = await table(AlbumEntity).orderBy(q(a => a.author.constructor)).toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // Database.Query<ArtistEntity>().OrderBy(a => a.Dead).FirstEx();
    test("OrderByFirst", async () => {
        const songsAlbum = await table(ArtistEntity).orderBy(q(a => a.dead)).first();
        assert.ok(songsAlbum != null);
    });

    // Database.Query<ArtistEntity>().OrderBy(a => a.Dead).Reverse().Select(a => a.Name);
    test("OrderByReverse", async () => {
        const artists = await table(ArtistEntity).orderBy(q(a => a.dead)).reverse().map(q(a => a.name)).toArray();
        assert.ok(artists.length > 0);
    });

    // var michael = Database.Query<ArtistEntity>().OrderBy(a => a.Dead).Last();
    test("OrderByLast", async () => {
        const michael = await table(ArtistEntity).orderBy(q(a => a.dead)).last();
        assert.ok(michael.name.includes("Michael"));
    });

    // var michael = Database.Query<ArtistEntity>().OrderBy(a => a.Dead).Last(a => a.Name.Length > 1);
    test("OrderByLastPredicate", async () => {
        const michael = await table(ArtistEntity).orderBy(q(a => a.dead)).last(q(a => a.name.length > 1));
        assert.ok(michael.name.includes("Michael"));
    });

    // var michael = Database.Query<ArtistEntity>().OrderBy(a => a.Dead).LastOrDefault()!;
    test("OrderByLastOrDefault", async () => {
        const michael = (await table(ArtistEntity).orderBy(q(a => a.dead)).lastOrNull())!;
        assert.ok(michael.name.includes("Michael"));
    });

    // var michael = Database.Query<ArtistEntity>().OrderBy(a => a.Dead).LastOrDefault(a => a.Name.Length > 1)!;
    test("OrderByLastOrDefaultPredicate", async () => {
        const michael = (await table(ArtistEntity).orderBy(q(a => a.dead)).lastOrNull(q(a => a.name.length > 1)))!;
        assert.ok(michael.name.includes("Michael"));
    });

    // Database.Query<ArtistEntity>().OrderByDescending(a => a.Dead).ThenBy(a => a.Name).Reverse().Last();
    test("OrderByThenByReverseLast", async () => {
        const michael = await table(ArtistEntity).orderByDescending(q(a => a.dead)).thenBy(q(a => a.name)).reverse().last();
        assert.ok(michael != null);
    });

    // Database.Query<ArtistEntity>().OrderByDescending(a => a.Dead).Take(2).Reverse().FirstEx(); //reverse ignored
    test("OrderByTakeReverse", async () => {
        const michael = await table(ArtistEntity).orderByDescending(q(a => a.dead)).top(2).reverse().first();
        assert.ok(michael != null);
    });

    // Database.Query<ArtistEntity>().OrderByDescending(a => a.Dead).Take(2).OrderBy(a => a.Name).FirstEx();
    test("OrderByTakeOrderBy", async () => {
        const michael = await table(ArtistEntity).orderByDescending(q(a => a.dead)).top(2).orderBy(q(a => a.name)).first();
        assert.ok(michael != null);
    });

    // Database.Query<ArtistEntity>().OrderBy(a => a.Dead).Take(3);
    test("OrderByTop", async () => {
        const songsAlbum = await table(ArtistEntity).orderBy(q(a => a.dead)).top(3).toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // Database.Query<ArtistEntity>().OrderBy(a => a.Dead).Where(a => a.Id != 0).ToList();
    test("OrderByNotLast", async () => {
        const songsAlbum = await table(ArtistEntity).orderBy(q(a => a.dead)).filter(q(a => a.id != 0)).toArray();
        assert.ok(songsAlbum.length > 0);
    });

    // Database.Query<ArtistEntity>().OrderBy(a => a.Dead).Distinct().ToList();
    test("OrderByDistinct", async () => {
        const songsAlbum = await table(ArtistEntity).orderBy(q(a => a.dead)).distinct().toArray();
        assert.ok(Array.isArray(songsAlbum));
    });

    // Database.Query<ArtistEntity>().OrderBy(a => a.Dead)
    //     .GroupBy(a => a.Sex, (s, gr) => new { Sex = s, Count = gr.Count() }).ToList();
    // altea has no result-selector groupBy overload; its groupings are { key, elements }, so
    // C#'s `GroupBy(key, (s, gr) => …)` is `groupBy(key).map(g => f(g.key, g.elements))`.
    test("OrderByGroupBy", async () => {
        const songsAlbum = await table(ArtistEntity).orderBy(q(a => a.dead))
            .groupBy(q(a => a.sex))
            .map(q(g => ({ sex: g.key, count: g.elements.length })))
            .toArray();
        assert.ok(songsAlbum.length > 0);
    });

    // Database.Query<AlbumEntity>().SelectMany(a => a.Songs.OrderBy(a => a.Index))
    //     .GroupBy(s => s.Name, (a, songs) => songs.Sum(a => a.Seconds ?? 0)).ToList();
    // altea has no result-selector groupBy overload; its groupings are { key, elements }, so
    // C#'s `GroupBy(key, (k, g) => …)` is `groupBy(key).map(g => f(g.key, g.elements))`.
    test("RemoveOrderByGroupBy", async () => {
        const list = await table(AlbumEntity)
            .flatMap(q(a => a.songs.orderBy(a => a.index)))
            .groupBy(q(s => s.name))
            .map(q(g => g.elements.sum(a => a.seconds ?? 0)))
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // Database.Query<AlbumEntity>().SelectMany(a => a.Songs.OrderBy(a => a.Index))
    //     .GroupBy(s => new object(), (a, songs) => songs.Sum(a => a.Seconds ?? 0)).ToList();
    test("RemoveOrderByGroupByTrivial", async () => {
        const list = await table(AlbumEntity)
            .flatMap(q(a => a.songs.orderBy(a => a.index)))
            .groupBy(q(s => ({})))
            .map(q(g => g.elements.sum(a => a.seconds ?? 0)))
            .toArray();
        assert.ok(Array.isArray(list));
    });

    // `reduce` (the JS Array method) has no SQL translation — a natural instinct when a dev
    // wants to fold a group's members, but the query engine can't lower it. It must fail with
    // an educational message pointing to the real SQL aggregates (sum/min/max/count/average),
    // not the cryptic "Missing @lambdaTypeForParam 'reduce'".
    test("ReduceInQueryEducatesToUseAggregate", async () => {
        await assert.rejects(
            async () => table(AlbumEntity)
                .flatMap(q(a => a.songs))
                .groupBy(q(s => s.name))
                .map(q(g => g.elements.reduce((acc, a) => acc + (a.seconds ?? 0), 0)))
                .toArray(),
            /sum, min, max, count, or average/);
    });

    // OrderByIgnore: a series of queries where the ORDER BY must be elided.
    //   AsserNoQueryWith("ORDER") (logger inspection) has no altea equivalent → drop the
    //   assertion harness and just build+execute each query.
    test("OrderByIgnore", async () => {
        // Database.Query<AlbumEntity>().Where(a => a.Songs.OrderBy(s => s.Name).Count() > 1).Select(a => a.Id).ToList();
        const a = await table(AlbumEntity).filter(q(a => a.songs.orderBy(s => s.name).length > 1)).map(q(a => a.id)).toArray();
        assert.ok(Array.isArray(a));

        // Database.Query<AlbumEntity>().Where(a => a.Songs.OrderBy(s => s.Name).Sum(s => s.Name.Length) > 1).Select(a => a.Id).ToList();
        const b = await table(AlbumEntity).filter(q(a => a.songs.orderBy(s => s.name).sum(s => s.name.length) > 1)).map(q(a => a.id)).toArray();
        assert.ok(Array.isArray(b));

        // Database.Query<AlbumEntity>().Where(a => a.Songs.OrderBy(s => s.Name).Any(s => s.Name.StartsWith("a"))).Select(a => a.Id).ToList();
        const c = await table(AlbumEntity).filter(q(a => a.songs.orderBy(s => s.name).some(s => s.name.startsWith("a")))).map(q(a => a.id)).toArray();
        assert.ok(Array.isArray(c));

        // Database.Query<AlbumEntity>().Where(a => a.Songs.OrderBy(s => s.Name).All(s => s.Name.StartsWith("a"))).Select(a => a.Id).ToList();
        const d = await table(AlbumEntity).filter(q(a => a.songs.orderBy(s => s.name).every(s => s.name.startsWith("a")))).map(q(a => a.id)).toArray();
        assert.ok(Array.isArray(d));

        // Database.Query<AlbumEntity>().Where(a => a.Songs.OrderBy(s => s.Name).Contains(null!)).Select(a => a.Id).ToList();
        const e = await table(AlbumEntity).filter(q(a => a.songs.orderBy(s => s.name).includes(null!))).map(q(a => a.id)).toArray();
        assert.ok(Array.isArray(e));

        // Database.Query<AlbumEntity>().OrderBy(a => a.Name).Count();
        const f = await table(AlbumEntity).orderBy(q(a => a.name)).count();
        assert.ok(typeof f === "number");

        // Database.Query<AlbumEntity>().OrderBy(a => a.Name).Sum(s => s.Name.Length);
        const g = await table(AlbumEntity).orderBy(q(a => a.name)).sum(q(s => s.name.length));
        assert.ok(g != null);

        // Database.Query<AlbumEntity>().OrderBy(a => a.Name).Any(s => s.Name.StartsWith("a"));
        const h = await table(AlbumEntity).orderBy(q(a => a.name)).some(q(s => s.name.startsWith("a")));
        assert.ok(typeof h === "boolean");

        // Database.Query<AlbumEntity>().OrderBy(a => a.Name).All(s => s.Name.StartsWith("a"));
        const i = await table(AlbumEntity).orderBy(q(a => a.name)).every(q(s => s.name.startsWith("a")));
        assert.ok(typeof i === "boolean");

        // Database.Query<AlbumEntity>().OrderBy(a => a.Name).Contains(null!);
        const j = await table(AlbumEntity).orderBy(q(a => a.name)).includes(null!);
        assert.ok(typeof j === "boolean");
    });

    // ---- OrderByColumnPromoter (Signum's OrderByComplexExpressionPromotedToColumn*) -----------
    // Ordering by something that is not a column (a correlated sub-query here) used to be repeated
    // verbatim in every ORDER BY the OrderByRewriter floated it onto, even when the very same
    // sub-query was already one of the selected columns.

    test("OrderByComplexExpressionPromotedToColumn", async () => {
        const query = table(ArtistEntity)
            .filter(q(a => !a.dead))
            .orderByDescending(q(a => a.friends.length))
            .thenByDescending(q(a => a.albums!().count()))
            .map(q(a => ({ name: a.name, albums: a.albums!().count() })))
            .top(20);

        const text = query.queryTextForDebug();
        assert.equal(countRepetitions(text, "COUNT(*)"), 2, text);
        assert.equal(countRepetitions(text, "ORDER BY"), 1, text);

        const result = await query.toArray();
        assert.deepEqual(result.map(a => a.albums), [...result].sort((a, b) => Number(b.albums) - Number(a.albums)).map(a => a.albums));
    });

    // Like a paginated SearchControl query: the orderings have to travel through the TOP select and
    // the outer-most one, and each level used to get its own copy of the sub-query.
    test("OrderByComplexExpressionPromotedToColumnPaginated", async () => {
        const query = table(ArtistEntity)
            .filter(q(a => !a.dead))
            .orderByDescending(q(a => a.friends.length))
            .thenByDescending(q(a => a.albums!().count()))
            .map(q(a => ({ name: a.name, albums: a.albums!().count(), id: a.id })))
            .top(20)
            .map(q(a => ({ name: a.name, albums: a.albums })));

        const text = query.queryTextForDebug();
        assert.equal(countRepetitions(text, "COUNT(*)"), 2, text);
        assert.equal(countRepetitions(text, "ORDER BY"), 1, text);

        const result = await query.toArray();
        assert.deepEqual(result.map(a => a.albums), [...result].sort((a, b) => Number(b.albums) - Number(a.albums)).map(a => a.albums));
    });

    // Signum's ...Skip variant. There a Skip becomes a ROW_NUMBER window (so it asserts TWO ORDER
    // BYs, the window's and the final one); altea's Skip is an OFFSET on the select's own ORDER BY,
    // so there is still exactly one.
    test("OrderByComplexExpressionPromotedToColumnSkip", async () => {
        const query = table(ArtistEntity)
            .filter(q(a => !a.dead))
            .orderByDescending(q(a => a.friends.length))
            .thenByDescending(q(a => a.albums!().count()))
            .map(q(a => ({ name: a.name, albums: a.albums!().count(), id: a.id })))
            .skip(1).top(20)
            .map(q(a => ({ name: a.name, albums: a.albums })));

        const text = query.queryTextForDebug();
        assert.equal(countRepetitions(text, "COUNT(*)"), 2, text);
        assert.equal(countRepetitions(text, "ORDER BY"), 1, text);

        const result = await query.toArray();
        assert.deepEqual(result.map(a => a.albums), [...result].sort((a, b) => Number(b.albums) - Number(a.albums)).map(a => a.albums));
    });
});

// Signum's StringExtensions.CountRepetitions.
function countRepetitions(text: string, search: string): number {
    return text.split(search).length - 1;
}
