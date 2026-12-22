import { test, describe, beforeAll } from "vitest";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import { Entity, MixinEntity, copyMixinsFrom } from "@altea/altea/data/entity";
import { MixinDeclarations } from "@altea/altea/data/mixinDeclarations";
import { cleanModified, isModifiedSelf, isGraphModified } from "@altea/altea/data/changes";
import { Temporal } from "@altea/altea/data/basics";
import { CorruptMixin } from "@altea/altea/data/corruptMixin";
import { reflect } from "@altea/altea/data/reflection";
import { hasDb, start } from "../setup";
import {
    NoteWithDateEntity, ColaboratorsMixin, ArtistEntity, CountryEntity, Sex,
} from "../../data/music";

// End-to-end proof of the mixin pattern: @mixin(() => [...]) on an entity + the
// `.mixin<M>()` accessor, both IN MEMORY (no database) and IN QUERIES (live, DB-gated).
// NoteWithDateEntity declares @mixin(() => [ColaboratorsMixin, CorruptMixin]); altea folds
// a mixin's fields flat onto the owner, so `.mixin(M)` is a typed cast that also asserts M
// is declared. Faithful ports of Signum's SelectTest mixin cases live in select.test.ts;
// this file is the dedicated, self-contained mixin exercise the roadmap calls for.

// A mixin that is never declared on any entity — used to assert the undeclared-mixin guard.
@reflect
class UndeclaredMixin extends MixinEntity {
    flag: boolean = false;
}

function makeCountry(id: number, name: string): CountryEntity {
    const c = CountryEntity.create({ name });
    c.id = id; c.isNew = false; c.rowVersion = 0n; cleanModified(c);
    return c;
}

function makeNote(): NoteWithDateEntity {
    return NoteWithDateEntity.create({
        title: "hello", text: "body",
        target: makeCountry(1, "USA"),
        otherTarget: null,
        creationTime: Temporal.PlainDateTime.from("2020-01-02T03:04:05"),
        creationDate: Temporal.PlainDate.from("2020-01-02"),
        releaseDate: null,
    });
}

describe("Mixin (in memory)", () => {

    // create() seeds declared mixin fields with their initializer defaults (altea inlines
    // mixin fields onto the entity, so `new Entity()` alone would skip their initializers).
    test("create seeds declared mixin field defaults", () => {
        const note = makeNote();
        assert.equal(note.mixin(CorruptMixin).corrupt, false);   // CorruptMixin.corrupt = false
    });

    // `.mixin(M)` is a typed cast: it returns the very same entity instance, and reads/writes
    // to the mixin's (flattened) fields go straight through to the owner.
    test("mixin() is a cast to the same instance and exposes mixin fields", () => {
        const note = makeNote();
        assert.equal(note.mixin(CorruptMixin), note);

        note.mixin(CorruptMixin).corrupt = true;
        assert.equal((note as unknown as CorruptMixin).corrupt, true);
        assert.equal(note.mixin(CorruptMixin).corrupt, true);
    });

    // The guard: calling `.mixin(M)` for a mixin that is not declared on the entity throws,
    // instead of silently returning `this` cast to M and reading phantom fields.
    test("mixin() throws for a mixin not declared on the entity", () => {
        const note = makeNote();
        assert.throws(() => note.mixin(UndeclaredMixin), /UndeclaredMixin.*not declared on.*NoteWithDate/);

        // CorruptMixin is real, but ArtistEntity does not declare it.
        const artist = ArtistEntity.create({ name: "A", dead: false, sex: Sex.Male, status: null, lastAward: null, friends: [] });
        assert.throws(() => artist.mixin(CorruptMixin), /CorruptMixin.*not declared on.*Artist/);
    });

    // Mixin fields participate in snapshot change tracking: editing one marks the OWNER
    // self-modified (their columns are folded into the owner's row image).
    test("editing a mixin field marks the owner self-modified", () => {
        const note = makeNote();
        note.id = "11111111-1111-1111-1111-111111111111"; note.isNew = false; note.rowVersion = 0n;
        cleanModified(note);
        assert.equal(isModifiedSelf(note), false);
        assert.equal(isGraphModified(note), false);

        note.mixin(CorruptMixin).corrupt = true;
        assert.equal(isModifiedSelf(note), true);
    });

    // copyMixinsFrom copies the mixin's OWN fields only. A mixin's type info also lists the bookkeeping
    // fields it inherits from BaseEntity; copying `_snapshot` handed the target the source's baseline, so
    // a workflow activity saved from the designer's model forgot its stored decision-option rows and
    // every save appended them again.
    test("copyMixinsFrom copies mixin fields, never the target's identity or baseline", () => {
        const stored = makeNote();
        stored.id = "11111111-1111-1111-1111-111111111111"; stored.isNew = false; stored.rowVersion = 3n;
        cleanModified(stored);
        const baseline = stored._snapshot;

        const model = makeNote();   // fresh: no id, isNew, `_snapshot === true`
        model.mixin(CorruptMixin).corrupt = true;

        copyMixinsFrom(stored, model);

        assert.equal(stored.mixin(CorruptMixin).corrupt, true);
        assert.equal(stored.id, "11111111-1111-1111-1111-111111111111");
        assert.equal(stored.isNew, false);
        assert.equal(stored.rowVersion, 3n);
        assert.equal(stored._snapshot, baseline);
        assert.equal(isModifiedSelf(stored), true);
    });
});

// Live mixin usage through the query provider — the binder resolves `entity.mixin(M).field`
// against the mixin's columns (folded into the owner table). Gated on ALTEA_TEST_DB.
describe.skipIf(!hasDb)("Mixin (in queries)", () => {
    beforeAll(async () => { await start(); });

    // Project a mixin field: Select(a => a.Mixin<CorruptMixin>().Corrupt).
    test("projects a mixin field", async () => {
        const list = await table(NoteWithDateEntity).map(q(a => a.mixin(CorruptMixin).corrupt)).toArray();
        assert.ok(list.length > 0);
        assert.ok(list.every(c => typeof c === "boolean"));
    });

    // Filter on a mixin field: Where(a => a.Mixin<CorruptMixin>().Corrupt == true).
    test("filters on a mixin field", async () => {
        const list = await table(NoteWithDateEntity)
            .filter(q(a => a.mixin(CorruptMixin).corrupt == true))
            .toArray();
        assert.ok(list.every(n => n.mixin(CorruptMixin).corrupt === true));
    });

    // Flatten a mixin collection: from n from c in n.Mixin<ColaboratorsMixin>().Colaborators.
    test("flattens a mixin collection", async () => {
        const result = await table(NoteWithDateEntity)
            .flatMap(q(n => n.mixin(ColaboratorsMixin).colaborators))
            .toArray();
        assert.ok(result.every(c => c.colaborator instanceof ArtistEntity));
    });

    // Projecting a whole mixin (detached from its main entity) is rejected — mirrors Signum.
    test("projecting a whole mixin throws", async () => {
        await assert.rejects(
            async () => table(NoteWithDateEntity).map(q(a => a.mixin(CorruptMixin))).toArray(),
            /without their main entity/);
    });
});

// A mixin's METHODS reach the owner: `mixin()` returns the entity itself, so a method declared on the mixin class
// (BPMPortal's `UserMixin.lastNameFirstName()`, Signum's `user.Mixin<UserMixin>().LastNameFirstName`) was "not a
// function" in memory. A name the owner already has stays the owner's.
@reflect
class GreetingMixin extends MixinEntity {
    salutation: string = "Hello";

    greet(this: GreetingMixin & { name: string }): string { return `${this.salutation}, ${this.name}`; }

    override toString(): string { return "the mixin's toString"; }
}

@reflect
class GreetedEntity extends Entity {
    name: string;

    override toString(): string { return this.name; }
}

describe("Mixin methods (in memory)", () => {
    test("a mixin's method runs on the owner; the owner's own members win", () => {
        MixinDeclarations.register(GreetedEntity, GreetingMixin);
        assert.ok(MixinDeclarations.isDeclared(GreetedEntity, GreetingMixin));

        const e = GreetedEntity.create({ name: "Ada" });
        assert.equal((e.mixin(GreetingMixin) as unknown as GreetingMixin & { name: string }).greet(), "Hello, Ada");
        assert.equal(e.toString(), "Ada");
    });
});
