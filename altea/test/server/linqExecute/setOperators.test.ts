import { test, beforeAll, describe } from "vitest";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import { hasDb, start } from "../setup";
import type { Lite } from "@altea/altea/data/lite";
import { Entity, type Type } from "@altea/altea/data/entity";
import { AlbumEntity, ArtistEntity, AwardNominationEntity, BandEntity, type IAuthorEntity, type SongEmbedded, type Status } from "../../data/music";

// Port of Signum.Test/LinqProvider/SetOperatorsTest.cs. C# → altea idiom:
//   .Concat / .Union / .Intersect / .Except   → .concat / .union / .intersect / .except
//   .DistinctBy / .UnionBy / .IntersectBy / .ExceptBy → the same names, camelCased
// There is no IEqualityComparer overload to refuse, so the Comparer cases have no counterpart.

const sorted = <T>(values: T[]): T[] => [...values].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
const distinct = <T>(values: T[]): T[] => [...new Set(values)];
const key = (e: Entity | Lite<Entity> | null): string | null =>
    e == null ? null : `${(e instanceof Entity ? e.getType() : e.entityType).name};${e.id}`;

describe.skipIf(!hasDb)("SetOperatorsTest", () => {
    beforeAll(async () => { await start(); });

    // ---- scalars ----------------------------------------------------------

    test("ConcatScalar", async () => {
        const names = await table(ArtistEntity).map(q(a => a.name))
            .concat(table(BandEntity).map(q(b => b.name)))
            .toArray();

        assert.equal(names.length, await table(ArtistEntity).count() + await table(BandEntity).count());
    });

    test("UnionScalar", async () => {
        const years = await table(AlbumEntity).map(q(a => a.year))
            .union(table(AlbumEntity).map(q(a => a.year)))
            .toArray();

        const expected = sorted(distinct(await table(AlbumEntity).map(q(a => a.year)).toArray()));
        assert.deepEqual(sorted(years), expected);
    });

    test("IntersectExceptScalar", async () => {
        const allYears = await table(AlbumEntity).map(q(a => a.year)).toArray();
        const midYear = sorted(allYears)[Math.floor(allYears.length / 2)];

        const intersect = await table(AlbumEntity).filter(q(a => a.year <= midYear)).map(q(a => a.year))
            .intersect(table(AlbumEntity).filter(q(a => a.year >= midYear)).map(q(a => a.year)))
            .toArray();

        assert.deepEqual(intersect, [midYear]);

        const except = await table(AlbumEntity).map(q(a => a.year))
            .except(table(AlbumEntity).filter(q(a => a.year >= midYear)).map(q(a => a.year)))
            .toArray();

        assert.deepEqual(sorted(except), sorted(distinct(allYears.filter(y => y < midYear))));
    });

    test("ConcatEnum", async () => {
        const sexes = await table(ArtistEntity).filter(q(a => a.dead)).map(q(a => a.sex))
            .concat(table(ArtistEntity).filter(q(a => !a.dead)).map(q(a => a.sex)))
            .toArray();

        assert.deepEqual(sorted(sexes), sorted(await table(ArtistEntity).map(q(a => a.sex)).toArray()));
    });

    test("ConcatNullableEnum", async () => {
        const status = await table(ArtistEntity).filter(q(a => a.dead)).map(q(a => a.status))
            .concat(table(ArtistEntity).filter(q(a => !a.dead)).map(q(a => null as Status | null)))
            .toArray();

        assert.equal(status.length, await table(ArtistEntity).count());
    });

    // ---- entities ---------------------------------------------------------

    test("ConcatEntities", async () => {
        const artists = await table(ArtistEntity).filter(q(a => a.dead))
            .concat(table(ArtistEntity).filter(q(a => !a.dead)))
            .toArray();

        assert.equal(artists.length, await table(ArtistEntity).count());
        assert.ok(artists.every(a => a.name != null)); // retrieved after the set operator
    });

    test("UnionEntitiesComparesById", async () => {
        const artists = await table(ArtistEntity)
            .union(table(ArtistEntity))
            .toArray();

        assert.equal(artists.length, await table(ArtistEntity).count());
    });

    test("IntersectExceptEntities", async () => {
        const dead = await table(ArtistEntity).filter(q(a => a.dead)).map(q(a => a.id)).toArray();

        const intersect = await table(ArtistEntity)
            .intersect(table(ArtistEntity).filter(q(a => a.dead)))
            .toArray();

        assert.deepEqual(sorted(intersect.map(a => a.id)), sorted(dead));

        const except = await table(ArtistEntity)
            .except(table(ArtistEntity).filter(q(a => a.dead)))
            .toArray();

        assert.equal(except.length, await table(ArtistEntity).count() - dead.length);
        assert.ok(except.every(a => !a.dead));
    });

    test("ConcatEntitiesImplementedBy", async () => {
        const authors = await table(ArtistEntity).map(q(a => a as IAuthorEntity))
            .concat(table(BandEntity).map(q(b => b as IAuthorEntity)))
            .toArray();

        assert.equal(authors.filter(a => a instanceof ArtistEntity).length, await table(ArtistEntity).count());
        assert.equal(authors.filter(a => a instanceof BandEntity).length, await table(BandEntity).count());
        assert.ok(authors.every(a => a.name != null));
    });

    test("UnionEntitiesImplementedByOverlap", async () => {
        const authors = await table(AlbumEntity).map(q(a => a.author))
            .union(table(ArtistEntity).map(q(a => a as IAuthorEntity)))
            .toArray();

        const expected = distinct([
            ...(await table(AlbumEntity).map(q(a => a.author.toLite())).toArray()).map(key),
            ...(await table(ArtistEntity).map(q(a => a.toLite())).toArray()).map(key),
        ]).length;

        assert.equal(authors.length, expected);
    });

    test("ConcatEntitiesImplementedByAll", async () => {
        const awards = await table(ArtistEntity).map(q(a => a.lastAward))
            .concat(table(BandEntity).map(q(b => b.lastAward)))
            .toArray();

        assert.equal(awards.length, await table(ArtistEntity).count() + await table(BandEntity).count());
        assert.equal(awards.filter(a => a != null).length,
            await table(ArtistEntity).count(q(a => a.lastAward != null)) + await table(BandEntity).count(q(b => b.lastAward != null)));
    });

    test("ConcatEntityWithNull", async () => {
        const list = await table(ArtistEntity).map(q(a => ({ artist: a as ArtistEntity | null, band: null as BandEntity | null })))
            .concat(table(BandEntity).map(q(b => ({ artist: null as ArtistEntity | null, band: b as BandEntity | null }))))
            .toArray();

        assert.equal(list.filter(a => a.artist != null && a.band == null).length, await table(ArtistEntity).count());
        assert.equal(list.filter(a => a.band != null && a.artist == null).length, await table(BandEntity).count());
    });

    // ---- lites ------------------------------------------------------------

    test("ConcatLites", async () => {
        const lites = await table(ArtistEntity).filter(q(a => a.dead)).map(q(a => a.toLite()))
            .concat(table(ArtistEntity).filter(q(a => !a.dead)).map(q(a => a.toLite())))
            .toArray();

        const expected = await table(ArtistEntity).map(q(a => a.toLite())).toArray();

        assert.equal(lites.length, expected.length);
        for (const l of lites)
            assert.equal(l.toString(), expected.single(e => e.is(l)).toString()); // model recomposed
    });

    test("UnionLitesImplementedBy", async () => {
        const lites = await table(AwardNominationEntity).map(q(a => a.author))
            .union(table(BandEntity).map(q(b => b.toLite() as Lite<IAuthorEntity>)))
            .toArray();

        const expected = distinct([
            ...(await table(AwardNominationEntity).map(q(a => a.author)).toArray()).map(key),
            ...(await table(BandEntity).map(q(b => b.toLite())).toArray()).map(key),
        ]);

        assert.equal(lites.length, expected.length);
        assert.ok(lites.every(l => l.toString() != null));
    });

    test("ConcatLitesCustomModelTypes", async () => {
        const awards = await table(AwardNominationEntity).filter(q(a => a.year < 2000)).map(q(a => a.award))
            .concat(table(AwardNominationEntity).filter(q(a => !(a.year < 2000))).map(q(a => a.award)))
            .toArray();

        const expected = await table(AwardNominationEntity).map(q(a => a.award)).toArray();

        assert.equal(awards.length, expected.length);
        assert.deepEqual(sorted(awards.map(key).map(String)), sorted(expected.map(key).map(String)));
    });

    test("ConcatLitesCustomModelMismatch", async () => {
        await assert.rejects(() =>
            table(ArtistEntity).map(q(a => a.toLite()))
                .concat(table(ArtistEntity).map(q(a => a.toLite(a.name + "!"))))
                .toArray());
    });

    test("ConcatLitesCustomModelExpression", async () => {
        const lites = await table(ArtistEntity).filter(q(a => a.dead)).map(q(a => a.toLite(a.name + "!")))
            .concat(table(ArtistEntity).filter(q(a => !a.dead)).map(q(a => a.toLite(a.name + "?"))))
            .toArray();

        assert.equal(lites.length, await table(ArtistEntity).count());
        assert.ok(lites.every(l => l.toString().endsWith("!") || l.toString().endsWith("?")));
    });

    // ---- anonymous / embedded / type -------------------------------------

    test("ConcatAnonymous", async () => {
        const list = await table(ArtistEntity)
            .map(q(a => ({ entity: a as IAuthorEntity, id: a.id, type: "Artist", name: a.name, lonely: a.lonely(), lastAward: a.lastAward })))
            .concat(table(BandEntity)
                .map(q(b => ({ entity: b as IAuthorEntity, id: b.id, type: "Band", name: b.name, lonely: b.lonely(), lastAward: b.lastAward }))))
            .toArray();

        assert.equal(list.filter(a => a.type == "Artist" && a.entity instanceof ArtistEntity).length, await table(ArtistEntity).count());
        assert.equal(list.filter(a => a.type == "Band" && a.entity instanceof BandEntity).length, await table(BandEntity).count());
        assert.ok(list.every(a => a.name == a.entity.name));
    });

    test("UnionAnonymousKeepsAllColumns", async () => {
        // Only sex is used afterwards, but the UNION has to compare name too
        const count = await table(ArtistEntity).map(q(a => ({ name: a.name, sex: a.sex })))
            .union(table(ArtistEntity).map(q(a => ({ name: a.name, sex: a.sex }))))
            .map(q(a => a.sex))
            .count();

        assert.equal(count, await table(ArtistEntity).count());
    });

    test("ConcatEmbedded", async () => {
        const songs = await table(AlbumEntity).map(q(a => a.bonusTrack))
            .concat(table(AlbumEntity).map(q(a => null as SongEmbedded | null)))
            .toArray();

        assert.equal(songs.length, await table(AlbumEntity).count() * 2);
        assert.equal(songs.filter(s => s != null).length, await table(AlbumEntity).count(q(a => a.bonusTrack != null)));
    });

    test("UnionEmbeddedValueSemantics", async () => {
        const songs = await table(AlbumEntity).filter(q(a => a.bonusTrack != null)).map(q(a => a.bonusTrack!))
            .union(table(AlbumEntity).filter(q(a => a.bonusTrack != null)).map(q(a => a.bonusTrack!)))
            .toArray();

        const rows = await table(AlbumEntity).filter(q(a => a.bonusTrack != null))
            .map(q(a => ({ name: a.bonusTrack!.name, duration: a.bonusTrack!.duration, seconds: a.bonusTrack!.seconds, index: a.bonusTrack!.index })))
            .toArray();
        const expected = distinct(rows.map(r => `${r.name}|${r.duration}|${r.seconds}|${r.index}`)).length;

        assert.equal(songs.length, expected);
    });

    test("ConcatType", async () => {
        const types = await table(AlbumEntity).map(q(a => a.author.getType() as Type<Entity>))
            .concat(table(ArtistEntity).map(q(a => a.getType() as Type<Entity>)))
            .distinct()
            .toArray();

        assert.deepEqual(sorted(types.map(t => t.name)), ["ArtistEntity", "BandEntity"]);
    });

    // ---- composition ------------------------------------------------------

    test("ConcatOrderByTake", async () => {
        const names = await table(ArtistEntity).map(q(a => a.name))
            .concat(table(BandEntity).map(q(b => b.name)))
            .orderBy(q(n => n))
            .top(3)
            .toArray();

        assert.equal(names.length, 3);
        assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }))); // ordered in SQL
    });

    test("ConcatPartsWithOrderByTake", async () => {
        const names = await table(ArtistEntity).orderBy(q(a => a.name)).map(q(a => a.name)).top(2)
            .concat(table(BandEntity).orderByDescending(q(b => b.name)).map(q(b => b.name)).top(1))
            .toArray();

        assert.equal(names.length, 3);
    });

    test("ChainedSetOperators", async () => {
        const count = await table(ArtistEntity).filter(q(a => a.dead)).map(q(a => a.toLite()))
            .concat(table(ArtistEntity).filter(q(a => !a.dead)).map(q(a => a.toLite())))
            .union(table(ArtistEntity).map(q(a => a.toLite())))
            .except(table(ArtistEntity).filter(q(a => a.dead)).map(q(a => a.toLite())))
            .count();

        assert.equal(count, await table(ArtistEntity).count(q(a => !a.dead)));
    });

    test("SetOperatorInSubquery", async () => {
        const albums = await table(AlbumEntity)
            .filter(q(al => table(ArtistEntity).filter(q(a => a.dead)).map(q(a => a as IAuthorEntity))
                .concat(table(BandEntity).map(q(b => b as IAuthorEntity)))
                .includes(al.author).$v))
            .map(q(a => a.toLite()))
            .toArray();

        const expected = await table(AlbumEntity)
            .filter(q(al => al.author instanceof BandEntity || (al.author as ArtistEntity).dead))
            .count();

        assert.equal(albums.length, expected);
    });

    test("ConcatWhereAfter", async () => {
        const list = await table(ArtistEntity).map(q(a => a as IAuthorEntity))
            .concat(table(BandEntity).map(q(b => b as IAuthorEntity)))
            .filter(q(a => a.name.startsWith("S")))
            .map(q(a => ({ name: a.name, lite: a.toLite() })))
            .toArray();

        const expected = await table(ArtistEntity).count(q(a => a.name.startsWith("S"))) + await table(BandEntity).count(q(a => a.name.startsWith("S")));

        assert.equal(list.length, expected);
    });

    // ---- By operators -----------------------------------------------------

    test("DistinctByScalar", async () => {
        const artists = await table(ArtistEntity).distinctBy(q(a => a.sex)).toArray();

        const expected = distinct(await table(ArtistEntity).map(q(a => a.sex)).toArray()).length;
        assert.equal(artists.length, expected);
        assert.equal(distinct(artists.map(a => a.sex)).length, expected);
        assert.ok(artists.every(a => a.name != null));
    });

    test("DistinctByRespectsOrder", async () => {
        const all = await table(ArtistEntity).toArray();

        const artists = await table(ArtistEntity).orderBy(q(a => a.id)).distinctBy(q(a => a.sex)).toArray();
        const expected = all.orderBy(a => a.id as number).distinctBy(a => a.sex);
        assert.deepEqual(sorted(artists.map(a => a.id)), sorted(expected.map(a => a.id)));

        const artistsDesc = await table(ArtistEntity).orderByDescending(q(a => a.id)).distinctBy(q(a => a.sex)).toArray();
        const expectedDesc = all.orderByDescending(a => a.id as number).distinctBy(a => a.sex);
        assert.deepEqual(sorted(artistsDesc.map(a => a.id)), sorted(expectedDesc.map(a => a.id)));
    });

    test("DistinctByEntityKey", async () => {
        const albums = await table(AlbumEntity).distinctBy(q(a => a.author)).toArray();

        const expected = distinct((await table(AlbumEntity).map(q(a => a.author.toLite())).toArray()).map(key)).length;
        assert.equal(albums.length, expected);
        assert.equal(distinct(albums.map(a => key(a.author))).length, expected);
    });

    test("DistinctByLiteKeyWithNulls", async () => {
        const nominations = await table(AwardNominationEntity).distinctBy(q(a => a.award)).toArray();

        const expected = distinct((await table(AwardNominationEntity).map(q(a => a.award)).toArray()).map(key)).length;
        assert.equal(nominations.length, expected);
    });

    test("DistinctByAnonymousKey", async () => {
        const albums = await table(AlbumEntity).distinctBy(q(a => ({ year: a.year, label: a.label }))).map(q(a => a.toLite())).toArray();

        const rows = await table(AlbumEntity).map(q(a => ({ year: a.year, label: a.label.toLite() }))).toArray();
        assert.equal(albums.length, distinct(rows.map(r => `${r.year}|${key(r.label)}`)).length);
    });

    test("DistinctByInSubquery", async () => {
        const bands = await table(BandEntity)
            .map(q(b => ({ name: b.name, count: b.members.distinctBy(m => m.member.sex).length })))
            .toArray();

        const expected = (await table(BandEntity).toArray())
            .map(b => ({ name: b.name, count: b.members.distinctBy(m => m.member.sex).length }));

        assert.deepEqual(bands.orderBy(a => a.name), expected.orderBy(a => a.name));
    });

    test("UnionByFirstWins", async () => {
        const list = await table(ArtistEntity).map(q(a => ({ name: a.name, side: "A" })))
            .unionBy(table(ArtistEntity).map(q(a => ({ name: a.name, side: "B" }))), q(x => x.name))
            .toArray();

        assert.equal(list.length, distinct(await table(ArtistEntity).map(q(a => a.name)).toArray()).length);
        assert.ok(list.every(a => a.side == "A"));
    });

    test("UnionByImplementedBy", async () => {
        const authors = await table(ArtistEntity).map(q(a => a as IAuthorEntity))
            .unionBy(table(BandEntity).map(q(b => b as IAuthorEntity)), q(a => a.name))
            .toArray();

        const expected = ((await table(ArtistEntity).toArray()) as IAuthorEntity[])
            .unionBy(await table(BandEntity).toArray(), a => a.name);

        assert.deepEqual(sorted(authors.map(key)), sorted(expected.map(key)));
    });

    test("IntersectByEntityKey", async () => {
        const albums = await table(AlbumEntity)
            .intersectBy(table(ArtistEntity).filter(q(a => a.dead)).map(q(a => a as IAuthorEntity)), q(al => al.author))
            .toArray();

        const dead = (await table(ArtistEntity).filter(q(a => a.dead)).map(q(a => a.toLite())).toArray()).map(key);
        const expected = (await table(AlbumEntity).toArray()).intersectBy(dead, al => key(al.author)).length;

        assert.equal(albums.length, expected);
        assert.ok(albums.every(al => dead.includes(key(al.author))));
    });

    test("ExceptByEntityKey", async () => {
        const artists = await table(ArtistEntity)
            .exceptBy(table(AlbumEntity).map(q(al => al.author)), q(a => a as IAuthorEntity))
            .toArray();

        const authors = (await table(AlbumEntity).map(q(al => al.author.toLite())).toArray()).map(key);
        const expected = (await table(ArtistEntity).toArray()).exceptBy(authors, a => key(a)).length;

        assert.equal(artists.length, expected);
    });

    test("ExceptByScalarKeyDistinct", async () => {
        const albums = await table(AlbumEntity)
            .exceptBy(table(AlbumEntity).filter(q(a => a.year < 2000)).map(q(a => a.year)), q(a => a.year))
            .toArray();

        const expected = (await table(AlbumEntity).toArray())
            .exceptBy(await table(AlbumEntity).filter(q(a => a.year < 2000)).map(q(a => a.year)).toArray(), a => a.year)
            .length;

        assert.equal(albums.length, expected);
        assert.equal(distinct(albums.map(a => a.year)).length, albums.length);
    });

    // ---- not supported ----------------------------------------------------

    test("InMemoryNotSupported", async () => {
        const names = ["A", "B"];

        assert.throws(() => table(ArtistEntity).map(q(a => a.name)).concat(names as never));
        assert.throws(() => table(ArtistEntity).exceptBy(["Michael Jackson"] as never, q(a => a.name)));
        assert.throws(() => table(ArtistEntity).unionBy([] as never, q(a => a.name)));
    });

    test("CollectionsNotSupported", async () => {
        await assert.rejects(() => table(BandEntity).map(q(b => ({ name: b.name, members: b.members })))
            .concat(table(BandEntity).map(q(b => ({ name: b.name, members: b.members }))))
            .toArray());
    });
});
