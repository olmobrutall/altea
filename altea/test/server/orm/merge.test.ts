import { beforeAll, describe } from "vitest";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import * as Database from "@altea/altea/server/Database";
import "@altea/altea/data/globals";
import { hasDb, start, txTest } from "../setup";
import { AlbumEntity, AlbumEntity_Song } from "../../data/music";

// Signum's Database.Merge: `current` ends up with exactly the keys of `should`. Runs inside txTest
// (rolled back); live execution is gated on ALTEA_TEST_DB.

describe.skipIf(!hasDb)("DatabaseMerge", () => {
    beforeAll(async () => { await start(); });

    // Give album A the songs of album B, matched by name: A's songs B lacks go, B's songs A lacks come.
    txTest("MergeSongsByName", async () => {
        const albums = await table(AlbumEntity).filter(q(a => a.songs.length > 0)).map(q(a => a.toLite())).top(2).toArray();
        assert.equal(albums.length, 2);
        const [a, b] = albums;

        // `album` is read off A's own row: a captured lite in an insert projection cannot be assigned.
        await Database.merge(null,
            table(AlbumEntity).filter(q(x => x.is(a))).flatMap(q(x => table(AlbumEntity_Song).filter(q(s => s.album.is(b)))
                .map(q(s => ({ album: x.toLite(), name: s.name, seconds: s.seconds, index: s.index, rowOrder: s.rowOrder }))))),
            table(AlbumEntity_Song).filter(q(s => s.album.is(a))),
            q(s => s.name));

        const namesOf = async (album: typeof a) =>
            (await table(AlbumEntity_Song).filter(q(s => s.album.is(album))).map(q(s => s.name)).toArray()).distinct().orderBy(n => n);

        assert.deepEqual(await namesOf(a), await namesOf(b));
    });
});
