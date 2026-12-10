import { test, describe, afterEach } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { Serializer, setSerializationAuth } from "@altea/altea/data/serializer";
import { cleanModified } from "@altea/altea/data/changes";
import { toInt } from "@altea/altea/data/basics";
import type { Entity } from "@altea/altea/data/entity";
import { cleanTypeName } from "@altea/altea/data/registration";
import { AlbumEntity, AlbumState, SongEmbedded } from "../album";
import { ArtistEntity, Sex } from "../artist";
import { CountryEntity, LabelEntity } from "../label";

// Signum's EntityJsonConverter reads every property of an entity the request did NOT mark modified: the
// entity's own changed values are ignored, but a modified entity or embedded below it is applied, through
// the write gate. No database: the "stored" graph is built by hand and handed out by `resolve`, the way
// PropertyAuthLogic's request deserializer hands out what it retrieved.

function stored(): { album: AlbumEntity; label: LabelEntity; country: CountryEntity; resolve: (tn: string, id: unknown) => Entity | undefined } {
    const country = CountryEntity.create({ name: "Spain" });
    country.id = 20; country.isNew = false; country.rowVersion = 1n;
    const label = LabelEntity.create({ name: "Stored label", country, owner: null });
    label.id = 10; label.isNew = false; label.rowVersion = 1n;
    const artist = ArtistEntity.create({ name: "Artist", dead: false, sex: Sex.Male, status: null, lastAward: null, friends: [] });
    artist.id = 30; artist.isNew = false; artist.rowVersion = 1n;
    const album = AlbumEntity.create({
        name: "Stored album", year: toInt(2000), author: artist, songs: [], label, state: AlbumState.Saved,
        bonusTrack: SongEmbedded.create({ name: "Stored bonus", duration: null, seconds: null }),
    });
    album.id = 1; album.isNew = false; album.rowVersion = 1n;
    for (const e of [country, label, artist, album])
        cleanModified(e);
    const byKey = new Map<string, Entity>([country, label, artist, album].map(e => [cleanTypeName(e.getType()) + "|" + String(e.id), e]));
    return { album, label, country, resolve: (tn, id) => byKey.get(tn + "|" + String(id)) };
}

// What a client posts: the stored graph as it would serialize it, edited by `edit`.
function wire(edit: (o: any) => void): string {
    const o = JSON.parse(Serializer.stringify(stored().album));
    // A hand-built embedded keeps its "new" flag through cleanModified of its owner; a stored one has none.
    delete o.bonusTrack.modified;
    edit(o);
    return JSON.stringify(o);
}

describe("deserializing onto an unmodified stored entity", () => {

    afterEach(() => setSerializationAuth(undefined));

    test("a modified sub-entity is applied, the unmodified root's own change is ignored", () => {
        const body = wire(o => {
            o.name = "Smuggled";                       // root not marked modified
            o.label.name = "New label"; o.label.modified = true;
        });
        const s = stored();
        const result = Serializer.parse(body, { resolve: s.resolve, onWarn: () => { } }) as AlbumEntity;

        assert.equal(result, s.album, "the stored root is returned");
        assert.equal(result.name, "Stored album", "the unmodified root's change is ignored");
        assert.equal(result.label, s.label, "the stored sub-entity is reused");
        assert.equal(s.label.name, "New label", "the modified sub-entity is applied");
    });

    test("the write gate applies to a modified sub-entity below an unmodified root", () => {
        setSerializationAuth({
            getMetadata: root => root.getType(),
            access: (route, meta) => meta === LabelEntity && route.propertyString() === "name" ? "readonly" : "writable",
        });
        const body = wire(o => { o.label.name = "New label"; o.label.modified = true; });
        const s = stored();
        Serializer.parse(body, { resolve: s.resolve, onWarn: () => { } });

        assert.equal(s.label.name, "Stored label", "a read-only member of the sub-entity keeps its stored value");
    });

    test("an embedded below an unmodified root follows its own modified flag", () => {
        const unmarked = stored();
        Serializer.parse(wire(o => { o.bonusTrack.name = "Smuggled"; }), { resolve: unmarked.resolve, onWarn: () => { } });
        assert.equal(unmarked.album.bonusTrack!.name, "Stored bonus", "an unmodified embedded's change is ignored");

        const marked = stored();
        Serializer.parse(wire(o => { o.bonusTrack.name = "New bonus"; o.bonusTrack.modified = true; }), { resolve: marked.resolve, onWarn: () => { } });
        assert.equal(marked.album.bonusTrack!.name, "New bonus", "a modified embedded is applied");
    });

    test("a reference changed on an unmodified root is ignored", () => {
        const body = wire(o => { o.label = { ...o.label, id: 99, name: "Other" }; });
        const s = stored();
        Serializer.parse(body, { resolve: s.resolve, onWarn: () => { } });
        assert.equal(s.album.label, s.label);
    });

    test("the stored entity takes the version the client loaded", () => {
        const s = stored();
        Serializer.parse(wire(o => { o.rowVersion = "7"; o.label.rowVersion = "3"; }), { resolve: s.resolve, onWarn: () => { } });
        assert.equal(s.album.rowVersion, 7n);
        assert.equal(s.label.rowVersion, 3n, "a sub-entity reused from the stored graph too");
    });
});
