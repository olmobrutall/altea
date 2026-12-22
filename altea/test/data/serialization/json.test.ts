import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { Serializer } from "@altea/altea/data/serializer";
import { IntegrityCheckException } from "@altea/altea/data/validation";
const { stringify: serialize, parse: deserialize } = Serializer;   // local aliases for the tests
import { Lite, LiteImp, registerCustomLite } from "@altea/altea/data/lite";
import type { PrimaryKey } from "@altea/altea/data/entity";
import { cleanModified, isModifiedSelf } from "@altea/altea/data/changes";
import { Temporal, toInt } from "@altea/altea/data/basics";
import {
    CountryEntity, ArtistEntity, AlbumEntity, AlbumEntity_Song, SongEmbedded,
    NoteWithDateEntity, Sex, Status, AlbumState, LabelEntity,
} from "../music";
import { GadgetEntity } from "../gadget";   // @column(false) / @serialize(false) fixture

// Unit tests for the JSON codec (Phase E). No database — the codec is pure and
// reflection-driven, so it round-trips hand-built entity graphs on either end.
// The core assertion is idempotency: serialize → deserialize → serialize is stable,
// which exercises structure, discriminators, coercion and the modified/snapshot flags
// all at once. Targeted asserts pin the specific behaviours on top of that.

function parse(json: string): any {
    return JSON.parse(json);
}

// A freshly built, id-stamped existing artist with a clean baseline snapshot.
function makeArtist(id: number, name: string): ArtistEntity {
    const a = ArtistEntity.create({ name, dead: false, sex: Sex.Male, status: null, lastAward: null, friends: [] });
    a.id = id; a.isNew = false; a.rowVersion = 1n;
    cleanModified(a);
    return a;
}

describe("EntityJson", () => {

    test("scalars, enums, idempotency (Auto)", () => {
        const a = ArtistEntity.create({ name: "Michael", dead: true, sex: Sex.Female, status: Status.Married, lastAward: null, friends: [] });
        a.id = 1; a.isNew = false; a.rowVersion = 5n;
        cleanModified(a);

        const json = serialize(a);
        const o = parse(json);
        assert.equal(o.$type, "Artist");
        assert.equal(o.id, 1);
        assert.equal(o.rowVersion, "5");             // bigint → string (exact past 2^53)
        assert.equal(o.sex, "Female");          // enum → member name
        assert.equal(o.status, "Married");
        assert.equal(o.dead, true);
        assert.equal(o.modified, undefined);    // clean ⇒ no flag

        const b = deserialize(json) as ArtistEntity;
        assert.ok(b instanceof ArtistEntity);
        assert.equal(b.name, "Michael");
        assert.equal(b.sex, Sex.Female);
        assert.equal(b.status, Status.Married);
        assert.equal(b.dead, true);
        assert.equal(b.id, 1);
        assert.equal(b.rowVersion, 5n);
        assert.equal(isModifiedSelf(b), false); // no `modified` ⇒ clean sentinel

        assert.equal(serialize(b), json);       // idempotent
    });

    test("Temporal, @implementedByAll reference, mixin fields", () => {
        const usa = CountryEntity.create({ name: "USA" });
        usa.id = 10; usa.isNew = false; usa.rowVersion = 0n; cleanModified(usa);

        const note = NoteWithDateEntity.create({
            title: "hello", text: "body",
            target: usa,                          // @implementedByAll (full, polymorphic)
            otherTarget: null,
            creationTime: Temporal.PlainDateTime.from("2020-01-02T03:04:05"),
            creationDate: Temporal.PlainDate.from("2020-01-02"),
            releaseDate: null,
        });
        (note as any).colaborators = [];          // ColaboratorsMixin field (not on the entity's own type)
        note.id = "11111111-1111-1111-1111-111111111111"; note.isNew = false; note.rowVersion = 0n;
        cleanModified(note);

        const json = serialize(note);
        const o = parse(json);
        assert.equal(o.creationTime, "2020-01-02T03:04:05");         // Temporal → ISO string
        assert.equal(o.creationDate, "2020-01-02");
        assert.equal(o.target.$type, "Country");              // poly ⇒ discriminator present in Auto
        assert.equal(o.target.id, 10);
        assert.equal(o.corrupt, false);                            // CorruptMixin field, flat
        assert.deepEqual(o.colaborators, []);                      // ColaboratorsMixin field, flat

        const n2 = deserialize(json) as NoteWithDateEntity;
        assert.ok(n2 instanceof NoteWithDateEntity);
        assert.ok(n2.creationTime instanceof Temporal.PlainDateTime);
        assert.equal(n2.creationTime.toString(), "2020-01-02T03:04:05");
        assert.ok(n2.target instanceof CountryEntity);
        assert.equal(n2.target.id, 10);
        assert.equal((n2 as any).corrupt, false);
        assert.equal(serialize(n2), json);
    });

    test("@implementedByAll Lite field carries the $lite discriminator (polymorphic)", () => {
        // A polymorphic lite field (@implementedByAll / @implementedBy) has no single declared type, so the
        // codec must always emit the $lite discriminator — otherwise the reader can't recover the target type
        // (the declared base `Lite<Entity>` isn't a persistable type). Regression for the field serializer
        // taking the declared base as the "expected" ctor and omitting $lite.
        const usa = CountryEntity.create({ name: "USA" });
        usa.id = 10; usa.isNew = false; usa.rowVersion = 0n; cleanModified(usa);

        const note = NoteWithDateEntity.create({
            title: "hello", text: "body",
            target: usa,
            otherTarget: usa.toLite(),            // @implementedByAll Lite<Entity> (polymorphic, non-null)
            creationTime: Temporal.PlainDateTime.from("2020-01-02T03:04:05"),
            creationDate: Temporal.PlainDate.from("2020-01-02"),
            releaseDate: null,
        });
        (note as any).colaborators = [];
        note.id = "22222222-2222-2222-2222-222222222222"; note.isNew = false; note.rowVersion = 0n;
        cleanModified(note);

        const o = parse(serialize(note));
        assert.equal(o.otherTarget.$lite, "Country");   // discriminator present ⇒ target type recoverable
        assert.equal(o.otherTarget.id, 10);

        const n2 = deserialize(serialize(note)) as NoteWithDateEntity;
        assert.ok(n2.otherTarget instanceof Lite);
        assert.equal(n2.otherTarget!.entityType, CountryEntity);
        assert.equal(n2.otherTarget!.id, 10);
    });

    test("thin lite and fat lite", () => {
        const a = makeArtist(2, "Alanis");

        const thin = serialize(a.toLite());
        const to = parse(thin);
        assert.equal(to.$lite, "Artist");
        assert.equal(to.id, 2);
        assert.equal(to.toStr, "Alanis");
        assert.equal(to.entity, undefined);

        const thinLite = deserialize(thin) as Lite<ArtistEntity>;
        assert.ok(thinLite instanceof Lite);
        assert.equal(thinLite.id, 2);
        assert.equal(thinLite.toString(), "Alanis");
        assert.equal(thinLite.entityOrNull, undefined);

        const fat = serialize(a.toLite(true));
        const fo = parse(fat);
        assert.equal(fo.$lite, "Artist");
        assert.ok(fo.entity != null && fo.entity.name === "Alanis");

        const fatLite = deserialize(fat) as Lite<ArtistEntity>;
        assert.ok(fatLite.entityOrNull instanceof ArtistEntity);
        assert.equal(fatLite.entity.name, "Alanis");
    });

    test("custom lite: default toLite builder + isCompatible selection with LiteImp fallback", () => {
        class CountryLite extends LiteImp<CountryEntity> {
            constructor(id: PrimaryKey, toStr: string, readonly iso: string) {
                super(id, CountryEntity, toStr);
            }
            static isCompatible(json: Record<string, unknown>): boolean {
                return typeof json.iso === "string";
            }
            static fromJson(json: Record<string, unknown>): Lite<CountryEntity> {
                return new CountryLite(json.id as PrimaryKey, (json.toStr as string) ?? "", json.iso as string);
            }
        }
        // Registered as the default custom lite: toLite() builds it from the entity (deriving iso),
        // and the codec rebuilds it from JSON via CountryLite.isCompatible / .fromJson.
        registerCustomLite(
            CountryEntity, CountryLite,
            q(e => new CountryLite(e.id, e.toString(), e.name.substring(0, 2).toUpperCase())),
            true,
        );

        // toLite() now yields the custom lite, carrying its model field.
        const usa = CountryEntity.create({ name: "USA" }); usa.id = 10; usa.isNew = false; cleanModified(usa);
        const built = usa.toLite();
        assert.ok(built instanceof CountryLite);
        assert.equal((built as CountryLite).iso, "US");

        const json = serialize(built);
        const o = parse(json);
        assert.equal(o.$lite, "Country");
        assert.equal(o.iso, "US");                                  // custom field, flat on the lite

        const back = deserialize(json) as CountryLite;
        assert.ok(back instanceof CountryLite);
        assert.equal(back.iso, "US");
        assert.equal(serialize(back), json);

        // A lite whose JSON lacks the custom field (isCompatible=false) falls back to LiteImp.
        const plainLite = new LiteImp<CountryEntity>(10, CountryEntity, "USA");
        const plain = deserialize(serialize(plainLite));
        assert.ok(plain instanceof LiteImp);
        assert.ok(!(plain instanceof CountryLite));
    });

    // A model field may itself be a lite (Signum's SkillLiteModel.SubTopic): `fromJson` reads it back through
    // the codec's `read`, so it arrives as a real Lite, not the raw `{ $lite, id, toStr }`.
    test("custom lite: a nested lite field round-trips as a Lite", () => {
        class LabelLite extends LiteImp<LabelEntity> {
            constructor(id: PrimaryKey, toStr: string, readonly homeCountry: Lite<CountryEntity> | null) {
                super(id, LabelEntity, toStr);
            }
            static isCompatible(json: Record<string, unknown>): boolean {
                return "homeCountry" in json;
            }
            static fromJson(json: Record<string, unknown>, read: (value: unknown) => unknown): Lite<LabelEntity> {
                return new LabelLite(json.id as PrimaryKey, (json.toStr as string) ?? "", read(json.homeCountry) as Lite<CountryEntity> | null);
            }
        }
        registerCustomLite(LabelEntity, LabelLite, q(l => new LabelLite(l.id, l.toString(), l.country.toLite())), false);

        const lite = new LabelLite(3, "Sony", new LiteImp<CountryEntity>(7, CountryEntity, "Japan"));
        const back = deserialize(serialize(lite)) as LabelLite;
        assert.ok(back instanceof LabelLite);
        assert.ok(back.homeCountry instanceof LiteImp);
        assert.equal(back.homeCountry!.entityType, CountryEntity);
        assert.equal(back.homeCountry!.id, 7);
        assert.equal(back.homeCountry!.toString(), "Japan");

        const none = deserialize(serialize(new LabelLite(4, "Indie", null))) as LabelLite;
        assert.equal(none.homeCountry, null);
    });

    test("embedded + part-entity collection: back-ref/order skipped and recovered", () => {
        const artist = makeArtist(2, "A");
        const album = AlbumEntity.create({
            name: "Alb", year: toInt(2000), author: artist,
            songs: [], bonusTrack: SongEmbedded.create({ name: "bt", duration: null, seconds: toInt(200), index: toInt(0) }),
            state: AlbumState.Saved,
        });
        album.id = 3; album.isNew = false; album.rowVersion = 0n;
        const s1 = AlbumEntity_Song.create({ name: "s1", duration: null, seconds: toInt(100), index: toInt(0) });
        const s2 = AlbumEntity_Song.create({ name: "s2", duration: Temporal.Duration.from("PT3M"), seconds: toInt(180), index: toInt(0) });
        album.songs = [s1, s2];

        const json = serialize(album);
        const o = parse(json);
        assert.equal(o.author.$type, "Artist");              // @implementedBy ⇒ discriminator
        assert.equal(o.songs[0].$type, undefined);                 // Auto, monomorphic ⇒ inferred
        assert.equal(o.songs[0].album, undefined);                 // @backReference skipped
        assert.equal(o.songs[0].rowOrder, undefined);                 // @rowOrder skipped
        assert.equal(o.bonusTrack.name, "bt");

        const a2 = deserialize(json) as AlbumEntity;
        assert.equal(a2.songs.length, 2);
        assert.ok(a2.bonusTrack instanceof SongEmbedded);
        // back-reference recovered as a fat lite pointing at the owner; order from index.
        assert.ok(a2.songs[0].album instanceof Lite);
        assert.equal(a2.songs[0].album.entityOrNull, a2);
        assert.equal(a2.songs[0].rowOrder, 0);
        assert.equal(a2.songs[1].rowOrder, 1);
        assert.equal(a2.songs[1].duration?.toString(), "PT3M");

        assert.equal(serialize(a2), json);                         // idempotent
    });

    test("a part at the root: a cycle through its back reference, unless detachedPart", () => {
        const album = AlbumEntity.create({
            name: "Alb", year: toInt(2000), author: makeArtist(2, "A"), songs: [], bonusTrack: null,
            state: AlbumState.Saved,
        });
        const s1 = AlbumEntity_Song.create({ name: "s1", duration: null, seconds: toInt(100), index: toInt(0) });
        album.songs = [s1];
        s1.album = album.toLite(true);                             // what deserializing the owner gives it

        assert.throws(() => Serializer.stringify(s1), /Cycle detected/);

        const o = JSON.parse(Serializer.stringify(s1, { detachedPart: true }));
        assert.equal(o.$type, "Album_Song");
        assert.equal(o.album, undefined);
        assert.equal(o.rowOrder, undefined);
        assert.equal(o.name, "s1");
        // Only a part at the ROOT: the owner itself serializes as before.
        assert.equal(Serializer.stringify(album, { detachedPart: true }), Serializer.stringify(album));
    });

    test("writeTypes Always vs Auto", () => {
        const artist = makeArtist(2, "A");
        const album = AlbumEntity.create({
            name: "Alb", year: toInt(2000), author: artist, songs: [],
            bonusTrack: SongEmbedded.create({ name: "bt", duration: null, seconds: toInt(1), index: toInt(0) }),
            state: AlbumState.New,
        });
        album.id = 3; album.isNew = false;
        album.songs = [AlbumEntity_Song.create({ name: "s1", duration: null, seconds: toInt(1), index: toInt(0) })];

        const auto = parse(serialize(album, { writeTypes: "Auto" }));
        assert.equal(auto.songs[0].$type, undefined);              // inferred
        assert.equal(auto.bonusTrack.$type, undefined);

        const always = parse(serialize(album, { writeTypes: "Always" }));
        assert.equal(always.$type, "Album");
        assert.equal(always.songs[0].$type, "Album_Song");  // explicit
        assert.equal(always.bonusTrack.$type, "SongEmbedded");
        assert.equal(always.songs[0].album, undefined);            // back-ref still skipped (both modes)

        // Both modes still round-trip.
        assert.ok(deserialize(serialize(album, { writeTypes: "Always" })) instanceof AlbumEntity);
        assert.ok(deserialize(serialize(album, { writeTypes: "Auto" })) instanceof AlbumEntity);
    });

    test("modified flag both directions", () => {
        const a = makeArtist(4, "Clean");
        assert.equal(parse(serialize(a)).modified, undefined);     // clean

        a.name = "Dirty";                                          // now self-modified vs its snapshot
        assert.equal(isModifiedSelf(a), true);
        assert.equal(parse(serialize(a)).modified, true);

        const revived = deserialize(serialize(a)) as ArtistEntity;
        assert.equal(isModifiedSelf(revived), true);               // modified:true ⇒ true sentinel

        // new entity (no id) is always modified
        const fresh = ArtistEntity.create({ name: "New", dead: false, sex: Sex.Male, status: null, lastAward: null, friends: [] });
        assert.equal(parse(serialize(fresh)).modified, true);
        assert.equal(parse(serialize(fresh)).id, null);
        const freshBack = deserialize(serialize(fresh)) as ArtistEntity;
        assert.ok(freshBack.id == null);          // new ⇒ no id (undefined)
        assert.equal(freshBack.isNew, true);
        assert.equal(isModifiedSelf(freshBack), true);
    });

    test("resolve guard: overlay when modified, skip + warn when not", () => {
        // modified ⇒ overlay onto the resolved original (identity preserved)
        const original = makeArtist(7, "Orig");
        const incoming = ArtistEntity.create({ name: "New", dead: false, sex: Sex.Male, status: null, lastAward: null, friends: [] });
        incoming.id = 7; incoming.isNew = false; incoming.rowVersion = 1n;   // no cleanModified ⇒ modified:true
        const resolve = (t: string, id: PrimaryKey) => (t === "Artist" && id === 7 ? original : undefined);

        const applied = deserialize(serialize(incoming), { resolve }) as ArtistEntity;
        assert.equal(applied, original);                           // same instance reused
        assert.equal(applied.name, "New");                         // overlaid
        assert.equal(isModifiedSelf(applied), true);

        // not modified but values differ ⇒ NOT applied + warn
        const original2 = makeArtist(7, "Orig");
        const clean = makeArtist(7, "Changed");                    // clean ⇒ no modified flag
        let warned = false;
        const applied2 = deserialize(serialize(clean), { resolve: () => original2, onWarn: () => { warned = true; } }) as ArtistEntity;
        assert.equal(applied2, original2);
        assert.equal(applied2.name, "Orig");                       // unchanged
        assert.equal(warned, true);

        // not modified and values match ⇒ no warn
        const original3 = makeArtist(7, "Same");
        const match = makeArtist(7, "Same");
        let warned3 = false;
        deserialize(serialize(match), { resolve: () => original3, onWarn: () => { warned3 = true; } });
        assert.equal(warned3, false);
    });

    test("assertModified: an unchanged part row is not a mismatch, though its back-reference and order are not sent", () => {
        const stored = () => {
            const album = AlbumEntity.create({
                name: "Alb", year: toInt(2000), author: makeArtist(2, "A"), songs: [], bonusTrack: null, state: AlbumState.Saved,
            });
            album.id = 3; album.isNew = false; album.rowVersion = 1n;
            const song = AlbumEntity_Song.create({ name: "s1", duration: null, seconds: toInt(100), index: toInt(0) });
            song.id = 30; song.isNew = false;
            song.album = album.toLite(); song.rowOrder = toInt(4);   // what a retrieve fills in
            album.songs = [song];
            cleanModified(song); cleanModified(album);
            return album;
        };
        const original = stored();
        const sent = stored();
        sent.name = "Changed";                                     // the owner is edited and flagged
        const resolve = (t: string, id: PrimaryKey) => t === "Album" && id === 3 ? original : t === "Album_Song" && id === 30 ? original.songs[0] : undefined;
        const applied = deserialize(serialize(sent), { resolve, assertModified: true }) as AlbumEntity;
        assert.equal(applied.name, "Changed");
    });

    test("assertModified: an unflagged entity that differs is an IntegrityCheckException naming the field", () => {
        const original = makeArtist(7, "Orig");
        const clean = makeArtist(7, "Changed");                    // clean ⇒ no modified flag
        assert.throws(
            () => deserialize(serialize(clean), { resolve: () => original, assertModified: true }),
            (e: unknown) => e instanceof IntegrityCheckException && "name" in e.modelState);
        assert.equal(original.name, "Orig");

        // the same payload without the switch: only the warning, which now names the field
        let message = "";
        deserialize(serialize(makeArtist(7, "Changed")), { resolve: () => makeArtist(7, "Orig"), onWarn: m => { message = m; } });
        assert.match(message, /\(name\)/);
    });

    test("@column(false) fields serialize; @serialize(false) fields do not", () => {
        const g = GadgetEntity.create({ name: "G", cachedLabel: "cached", secret: "hunter2" });
        g.id = 1; g.isNew = false; cleanModified(g);

        const o = parse(serialize(g));
        assert.equal(o.name, "G");
        assert.equal(o.cachedLabel, "cached");        // @column(false) ⇒ still serialized
        assert.equal("secret" in o, false);           // @serialize(false) ⇒ omitted
        assert.equal("isNew" in o, false);            // framework bookkeeping (@serialize(false))
        assert.equal("_snapshot" in o, false);

        const back = deserialize(serialize(g)) as GadgetEntity;
        assert.equal(back.cachedLabel, "cached");     // @column(false) field round-trips
        assert.equal(back.secret, "");                // @serialize(false) field left at its default
        assert.equal(serialize(back), serialize(g));  // idempotent
    });

    test("dynamic top-level: array, dictionary, identity reuse", () => {
        const c1 = CountryEntity.create({ name: "A" }); c1.id = 10; c1.isNew = false; cleanModified(c1);
        const c2 = CountryEntity.create({ name: "B" }); c2.id = 11; c2.isNew = false; cleanModified(c2);

        const arr = deserialize(serialize([c1, c2])) as CountryEntity[];
        assert.ok(Array.isArray(arr) && arr.length === 2);
        assert.ok(arr[0] instanceof CountryEntity && arr[0].name === "A");
        assert.equal(arr[1].id, 11);

        const dict = deserialize(serialize({ x: c1, y: c1.toLite() })) as { x: CountryEntity; y: Lite<CountryEntity> };
        assert.ok(dict.x instanceof CountryEntity);
        assert.ok(dict.y instanceof Lite);
        assert.equal(dict.y.id, 10);

        // the same entity referenced twice deserializes to one shared instance
        const shared = deserialize(serialize({ a: c1, b: c1 })) as { a: CountryEntity; b: CountryEntity };
        assert.equal(shared.a, shared.b);
    });
});

// Signum's ObjectDumper prints an object it has already printed as `[ALREADY]`; the dump the diff log stores did the
// same with nothing — it threw on the cycle a fat lite back to its owner makes (an invest position whose request lite
// is fat and lists the position again). The wire keeps the error.
describe("dump: a cycle is a reference", () => {
    test("a fat lite back to the entity being dumped is written as $already; stringify still throws", () => {
        const label = LabelEntity.create({ name: "Self", country: CountryEntity.create({ name: "USA" }), owner: null });
        label.id = toInt(7) as PrimaryKey;
        label.isNew = false;
        label.owner = label.toLite(true);

        const dump = Serializer.dump(label);
        const parsed = JSON.parse(dump) as { owner: { entity: { $already?: boolean; id: unknown } } };
        assert.equal(parsed.owner.entity.$already, true);
        assert.equal(parsed.owner.entity.id, 7);

        assert.throws(() => Serializer.stringify(label), /Cycle detected serializing LabelEntity/);
    });
});
