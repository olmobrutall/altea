import { test, beforeAll, describe } from "vitest";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import "@altea/altea/data/globals"; // String.contains / Lite.contains / … (SQL-mappable)
import { hasDb, start } from "../setup";
import { ArtistEntity, BandEntity, Sex } from "../../data/music";

// Port of Signum.Test/LinqProvider/InDBTest.cs. C# → altea idiom:
//   Database.Query<T>()  → table(T)            .Where(...) → .filter(...)
//   .Select(...)         → .map(...)           .SingleEx()/.Single() → await .single()
//   .ToList()/.ToArray() → await .toArray()    a.Sex == Sex.Female → a.sex == Sex.Female
//   a.ToLite()           → a.toLite()          a.Friends.Contains(x) → a.friends.includes(x)
// Terminals are async (the connector is async-only). Live execution is gated on
// ALTEA_TEST_DB; without it the suite is skipped but still compiles.
//
// EVERY test in this file depends on the entity→query bridge `entity.inDB(selector)`
// / `lite.inDB()` (re-query a single in-memory entity against the database). altea
// implements it (both the `.inDB().map(...).single()` query form and the
// `.inDB(selector)` shortcut), so every test runs live. Inside an outer query a
// nested `.inDB()...single()` is read via `.$v` (its scalar value in the correlated
// subquery). AutoExpressionField properties (ArtistEntity.isMale()) and Lite-element
// Contains over a part-entity collection subquery are exercised too.

describe.skipIf(!hasDb)("InDbTest", () => {
    beforeAll(async () => { await start(); });

    // private static ArtistEntity GetFemale() => Database.Query<ArtistEntity>().Where(a => a.Sex == Sex.Female).Single();
    const getFemale = () => table(ArtistEntity).filter(q(a => a.sex == Sex.Female)).single();

    // var female = GetFemale();
    // Assert.Equal(Sex.Female, female.InDB().Select(a => a.Sex).Single());
    // Assert.Equal(Sex.Female, female.ToLite().InDB().Select(a => a.Sex).Single());
    test("InDbTestSimple", async () => {
        const female = await getFemale();
        assert.equal(Sex.Female, await female.inDB().map(q(a => a.sex)).single());
        assert.equal(Sex.Female, await female.toLite().inDB().map(q(a => a.sex)).single());
    });

    // var female = GetFemale();
    // var friends = female.InDB().Select(a => a.Friends.ToList()).Single();
    // friends = female.ToLite().InDB().Select(a => a.Friends.ToList()).Single();
    test("InDbTestSimpleList", async () => {
        const female = await getFemale();
        let friends = await female.inDB().map(q(a => a.friends)).single();
        assert.ok(Array.isArray(friends));
        friends = await female.toLite().inDB().map(q(a => a.friends)).single();
        assert.ok(Array.isArray(friends));
    });

    // var female = GetFemale();
    // Assert.Equal(Sex.Female, female.InDB(a => a.Sex));
    // Assert.Equal(Sex.Female, female.ToLite().InDB(a => a.Sex));
    test("InDbTestSelector", async () => {
        const female = await getFemale();
        assert.equal(Sex.Female, await female.inDB(q(a => a.sex)));
        assert.equal(Sex.Female, await female.toLite().inDB(q(a => a.sex)));
    });

    // var female = GetFemale();
    // var friends = female.InDB(a => a.Friends.ToList());
    // friends = female.ToLite().InDB(a => a.Friends.ToList());
    test("InDbTestSelectosList", async () => {
        const female = await getFemale();
        let friends = await female.inDB(q(a => a.friends));
        assert.ok(Array.isArray(friends));
        friends = await female.toLite().inDB(q(a => a.friends));
        assert.ok(Array.isArray(friends));
    });

    // var female = GetFemale();
    // var list = Database.Query<ArtistEntity>().Where(a => a.Sex != female.InDB().Select(a2 => a2.Sex).Single()).ToList();
    // Assert.True(list.Count > 0);
    // list = Database.Query<ArtistEntity>().Where(a => a.Sex != female.ToLite().InDB().Select(a2 => a2.Sex).Single()).ToList();
    // Assert.True(list.Count > 0);
    test("InDbQueryTestSimple", async () => {
        const female = await getFemale();
        let list = await table(ArtistEntity)
            .filter(q(a => a.sex != female.inDB().map(q(a2 => a2.sex)).single().$v))
            .toArray();
        assert.ok(list.length > 0);
        list = await table(ArtistEntity)
            .filter(q(a => a.sex != female.toLite().inDB().map(q(a2 => a2.sex)).single().$v))
            .toArray();
        assert.ok(list.length > 0);
    });

    // var female = GetFemale();
    // var list = Database.Query<ArtistEntity>().Where(a => female.InDB().Select(a2 => a2.Friends).Single().Contains(a.ToLite())).ToList();
    // Assert.True(list.Count > 0);
    // list = Database.Query<ArtistEntity>().Where(a => female.ToLite().InDB().Select(a2 => a2.Friends).Single().Contains(a.ToLite())).ToList();
    // Assert.True(list.Count > 0);
    test("InDbQueryTestSimpleList", async () => {
        const female = await getFemale();
        let list = await table(ArtistEntity)
            .filter(q(a => female.inDB().map(q(a2 => a2.friends)).single().$v.some(f => f.friend.is(a.toLite()))))
            .toArray();
        assert.ok(list.length > 0);
        list = await table(ArtistEntity)
            .filter(q(a => female.toLite().inDB().map(q(a2 => a2.friends)).single().$v.some(f => f.friend.is(a.toLite()))))
            .toArray();
        assert.ok(list.length > 0);
    });

    // var female = GetFemale();
    // var list = Database.Query<ArtistEntity>().Where(a => a.Sex != female.InDB(a2 => a2.Sex)).ToList();
    // Assert.True(list.Count > 0);
    // list = Database.Query<ArtistEntity>().Where(a => a.Sex != female.ToLite().InDB(a2 => a2.Sex)).ToList();
    // Assert.True(list.Count > 0);
    test("InDbQueryTestSimpleSelector", async () => {
        const female = await getFemale();
        let list = await table(ArtistEntity)
            .filter(q(a => a.sex != female.inDB(q(a2 => a2.sex))))
            .toArray();
        assert.ok(list.length > 0);
        list = await table(ArtistEntity)
            .filter(q(a => a.sex != female.toLite().inDB(q(a2 => a2.sex))))
            .toArray();
        assert.ok(list.length > 0);
    });

    // var female = GetFemale();
    // var list = Database.Query<ArtistEntity>().Where(a => female.InDB(a2 => a2.Friends).Contains(a.ToLite())).ToList();
    // Assert.True(list.Count > 0);
    // list = Database.Query<ArtistEntity>().Where(a => female.ToLite().InDB(a2 => a2.Friends).Contains(a.ToLite())).ToList();
    // Assert.True(list.Count > 0);
    test("InDbQueryTestSimpleListSelector", async () => {
        const female = await getFemale();
        let list = await table(ArtistEntity)
            .filter(q(a => female.inDB(q(a2 => a2.friends)).some(f => f.friend.is(a.toLite()))))
            .toArray();
        assert.ok(list.length > 0);
        list = await table(ArtistEntity)
            .filter(q(a => female.toLite().inDB(q(a2 => a2.friends)).some(f => f.friend.is(a.toLite()))))
            .toArray();
        assert.ok(list.length > 0);
    });

    // var artistsInBands = (from b in Database.Query<BandEntity>() from a in b.Members
    //                       select new { MaxAlbum = a.InDB(ar => ar.IsMale) }).ToList();
    test("SelectManyInDB", async () => {
        const artistsInBands = await table(BandEntity)
            .flatMap(q(b => b.members))
            .map(q(a => ({ name: a.member.name, isMale: a.member.inDB(q(ar => ar.isMale())) })))
            .toArray();
        assert.ok(artistsInBands.length > 0);
        assert.ok(artistsInBands.every(x => typeof x.isMale === "boolean"));
    });
});
