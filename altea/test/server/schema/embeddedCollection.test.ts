import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { reflect, setDatabaseSchema } from "@altea/altea/data/reflection"; // anchor for the transformer's @field injection
import { Entity, EmbeddedEntity, MixinEntity } from "@altea/altea/data/entity";
import { MixinDeclarations } from "@altea/altea/data/mixinDeclarations";
import { Lite } from "@altea/altea/data/lite";
import { legacyColumnName, entity, part, backReference, valueField, rowOrder, implementedBy, uniqueIndex } from "@altea/altea/data/decorators";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { IsNullable } from "@altea/altea/server/schema/dbType";
import { wireOwnedChildren } from "@altea/altea/server/saver";

// A COLLECTION DECLARED INSIDE AN EMBEDDED — Signum's `MList<T>` on an `EmbeddedEntity`
// (Signum.Test's own EmbeddedConfigEmbedded.Awards is exactly this shape).
//
// An embedded is FLATTENED onto its owner's row, so it has no id and no table of its own. A
// collection declared inside one therefore belongs to the entity that HOLDS the embedded: the row
// type's `@backReference` names that entity, never the embedded. This file pins the schema half —
// the physical naming in both modes, and the check that refuses a back reference pointing anywhere
// else. DB-free: builds the schema in memory.

@entity("Main", "Master")
class EcTag extends Entity {
    name: string;
}

@entity("Main", "Master")
class EcOwner extends Entity {
    title: string;
    // The embedded is NULLABLE, which is the ordinary case (and the one whose rows must be swept
    // when it is cleared — see the ORM suite).
    settings: EcSettings | null;
}

@reflect
class EcSettings extends EmbeddedEntity {
    label: string | null;
    // The collection, one level down. Its rows point back at EcOwner.
    tags: EcOwner_Tag[];
}

@part
class EcOwner_Tag extends Entity {
    @backReference
    owner: Lite<EcOwner>;

    // Signum's [PreserveOrder]: the row's index in the collection, wired by the save cascade.
    @legacyColumnName("Order")
    @rowOrder
    rowOrder: number;

    @valueField
    tag: Lite<EcTag>;
}

// A second embedded, nested inside the first — the collection is then two members deep.
@entity("Main", "Master")
class EcDeepOwner extends Entity {
    outer: EcOuter | null;
}

@reflect
class EcOuter extends EmbeddedEntity {
    inner: EcInner | null;
}

@reflect
class EcInner extends EmbeddedEntity {
    tags: EcDeepOwner_Tag[];
}

@part
class EcDeepOwner_Tag extends Entity {
    @backReference
    owner: Lite<EcDeepOwner>;

    @valueField
    tag: Lite<EcTag>;
}

// The refusal case: the row points at the EMBEDDED (which has no table) instead of the entity.
@entity("Main", "Master")
class EcBadOwner extends Entity {
    settings: EcBadSettings | null;
}

@reflect
class EcBadSettings extends EmbeddedEntity {
    tags: EcBad_Tag[];
}

@part
class EcBad_Tag extends Entity {
    // Wrong on purpose: an embedded is not a table, so nothing can reference it.
    @backReference
    owner: Lite<EcTag>;
}

// The CROSS-PACKAGE shape: a row type declared where the owning entity cannot be named (a framework
// package whose owner is an application entity), so its back reference is an empty @implementedBy the
// application widens with decorateField(…, implementedBy(…)). This is how the three directory configurations reach
// eastwind's ApplicationConfigurationEntity.
@entity("Main", "Master")
class EcAppOwner extends Entity {
    settings: EcAppSettings | null;
}

@reflect
class EcAppSettings extends EmbeddedEntity {
    tags: EcApp_Tag[];
}

@part
class EcApp_Tag extends Entity {
    @backReference @implementedBy(() => []) owner: Lite<Entity>;

    @valueField
    tag: Lite<EcTag>;
}

// What the application's EntityOverrides does.
EcApp_Tag.decorateField(q(t => t.owner), implementedBy(() => [EcAppOwner]));

function build(configure?: (sb: SchemaBuilder) => void): SchemaBuilder {
    const sb = new SchemaBuilder();
    configure?.(sb);
    return sb;
}

describe("collections inside embeddeds", () => {

    test("the owner's table carries NO column for the collection (the rows live in the child table)", () => {
        const sb = build();
        const cols = Object.keys(sb.include(EcOwner as any).table.columns);
        assert.ok(cols.includes("Settings_Label"), cols.join(", "));      // the embedded IS flattened
        assert.ok(cols.includes("Settings_HasValue"), cols.join(", "));
        assert.ok(!cols.some(c => c.includes("Tags")), cols.join(", "));  // …but the collection is not
    });

    test("the child table's back reference points at the ENTITY that holds the embedded", () => {
        const sb = build();
        sb.include(EcOwner as any);
        const child = sb.include(EcOwner_Tag as any).table;
        const fk = child.fields["owner"].field.columns()[0];
        assert.equal(fk.name, "OwnerID");
        assert.equal(fk.referenceTable!.type, EcOwner as any);
    });

    test("a back reference that does NOT name the holding entity is refused at schema build", () => {
        const sb = build();
        sb.include(EcBadOwner as any);
        assert.throws(() => sb.complete(), (e: Error) => {
            // The message names the ROUTE through the embedded, not just the member.
            assert.match(e.message, /settings\.tags/);
            assert.match(e.message, /collection inside an embedded/);
            return true;
        });
    });

    test("normal mode names the child table after the ROW TYPE (altea's own rule, unchanged)", () => {
        const sb = build(sb => { sb.settings.isPostgres = true; });
        sb.include(EcOwner as any);
        assert.equal(sb.include(EcOwner_Tag as any).table.name.name, "ec_owner__tag");
    });

    test("legacy mode names it from the whole ROUTE, as Signum's NameSequence does", () => {
        const sb = build(sb => { sb.settings.isPostgres = true; sb.settings.legacyMode = true; });
        sb.include(EcOwner as any);
        // Signum: table.Name.Name + "_" + NameSequence("Settings" + "Tags")
        assert.equal(sb.include(EcOwner_Tag as any).table.name.name, "ec_owner_settings_tags");
    });

    test("legacy mode composes EVERY member of a nested route", () => {
        const sb = build(sb => { sb.settings.isPostgres = true; sb.settings.legacyMode = true; });
        sb.include(EcDeepOwner as any);
        assert.equal(sb.include(EcDeepOwner_Tag as any).table.name.name, "ec_deep_owner_outer_inner_tags");
    });

    // The save cascade's wiring half, which has to reach one member deeper than the entity's own
    // fields: each row is pointed at the ENTITY holding the embedded (an embedded has no id) and
    // numbered by its index.
    test("the save cascade wires each row to the holding ENTITY and numbers it", () => {
        const owner = EcOwner.create({
            title: "w",
            settings: EcSettings.create({
                label: null,
                tags: [EcOwner_Tag.create({ tag: null! }), EcOwner_Tag.create({ tag: null! })],
            }),
        });
        owner.id = 42 as any;
        owner.isNew = false;

        wireOwnedChildren(owner);

        const rows = owner.settings!.tags;
        assert.deepEqual(rows.map(r => r.rowOrder), [0, 1]);
        assert.ok(rows.every(r => (r.owner as any) === owner), "pointed at the entity, not the embedded");
    });

    // Option the application picks when the row type cannot name its owner.
    test("a back reference may be an @implementedBy the application widened", () => {
        const sb = build();
        sb.include(EcAppOwner as any);
        sb.complete();
        const child = sb.include(EcApp_Tag as any).table;
        const cols = child.fields["owner"].field.columns();
        assert.equal(cols.length, 1, "one implementation, one column");
        assert.equal(cols[0].referenceTable!.type, EcAppOwner as any);
        // A polymorphic column is normally nullable (only one of several is filled); a back reference
        // resolves to exactly one, so it carries the field's own nullability — Signum's ParentID is NOT NULL.
        assert.equal(cols[0].nullable, IsNullable.No);
    });

    test("legacy mode names that same column ParentID", () => {
        const sb = build(sb => { sb.settings.isPostgres = true; sb.settings.legacyMode = true; });
        sb.include(EcAppOwner as any);
        const cols = Object.keys(sb.include(EcApp_Tag as any).table.columns);
        assert.ok(cols.includes("parent_id"), cols.join(", "));
        assert.ok(!cols.some(c => c.startsWith("owner_id")), cols.join(", "));
    });

    test("legacy mode treats it as an MLIST table: no Ticks, and a ParentID back reference", () => {
        const sb = build(sb => { sb.settings.isPostgres = true; sb.settings.legacyMode = true; });
        sb.include(EcOwner as any);
        const cols = Object.keys(sb.include(EcOwner_Tag as any).table.columns);
        // An MList table is not an entity in Signum, so it has no concurrency stamp…
        assert.ok(!cols.some(c => /ticks/i.test(c)), cols.join(", "));
        // …its back reference is always ParentID, and its value column is named from the element
        // TYPE (EcTag), not from the `tag` field altea invented for the row.
        assert.ok(cols.includes("parent_id"), cols.join(", "));
        assert.ok(cols.includes("ec_tag_id"), cols.join(", "));
    });
});

// ---- an MList of SCALARS ----------------------------------------------------------------------------
//
// Signum's `MList<string>` (AppEntity.RedirectUrls): GenerateField adds no name for a value element, so
// the column is the void NameSequence's own text — `Value` / `value` — whatever altea calls the field.

@entity("Main", "Master")
class EcScalarOwner extends Entity {
    urls: EcScalarOwner_Url[];
}

@part
class EcScalarOwner_Url extends Entity {
    @backReference owner: Lite<EcScalarOwner>;

    @valueField url: string;
}

describe("an MList of scalars", () => {

    test("normal mode names the column after the field", () => {
        const sb = build(sb => { sb.settings.isPostgres = true; });
        sb.include(EcScalarOwner as any);
        const cols = Object.keys(sb.include(EcScalarOwner_Url as any).table.columns);
        assert.ok(cols.includes("url"), cols.join(", "));
    });

    test("legacy mode names it Value, as Signum does", () => {
        const sb = build(sb => { sb.settings.isPostgres = true; sb.settings.legacyMode = true; });
        sb.include(EcScalarOwner as any);
        const cols = Object.keys(sb.include(EcScalarOwner_Url as any).table.columns);
        assert.ok(cols.includes("value") && !cols.includes("url"), cols.join(", "));
    });
});

// ---- an MList table's SCHEMA follows its OWNER ------------------------------------------------------
//
// Signum's `GenerateTableNameCollection` takes `sn = table.Name.Schema` from the OWNER and never asks
// where the element type came from — an MList table is not a type there at all. It only shows where the
// two disagree: Southwind's `AzureADRoleMappingEmbedded` is declared in the auth-azuread assembly
// (schema `auth`) but held by the app's own ApplicationConfiguration, and Signum's table is
// `public.application_configuration_azure_ad_role_mapping`.

@entity("Main", "Master")
class EcSchemaOwner extends Entity {
    tags: EcSchemaOwner_Tag[];
}

// The row type is declared as if it belonged to another package's schema (what
// `setDatabaseSchema` expresses, and what a per-package `setDefaultDatabaseSchema` would do for a real
// module). Its OWNER stays in the connection's default schema.
@part
class EcSchemaOwner_Tag extends Entity {
    @backReference owner: Lite<EcSchemaOwner>;

    @valueField tag: Lite<EcTag>;
}
setDatabaseSchema("elsewhere", EcSchemaOwner_Tag);

describe("an MList row table's schema", () => {

    test("altea's own rule puts it in the row TYPE's schema", () => {
        const sb = build(sb => { sb.settings.isPostgres = true; });
        sb.include(EcSchemaOwner as any);
        assert.equal(sb.include(EcSchemaOwner_Tag as any).table.name.schema.name, "elsewhere");
    });

    test("legacy mode puts it in the OWNER's schema, as Signum does", () => {
        const sb = build(sb => { sb.settings.isPostgres = true; sb.settings.legacyMode = true; });
        const owner = sb.include(EcSchemaOwner as any).table;
        assert.equal(sb.include(EcSchemaOwner_Tag as any).table.name.schema.name, owner.name.schema.name);
    });
});

// ---- a collection declared on a MIXIN ---------------------------------------------------------------
//
// A mixin is flattened onto its owner's row just like an embedded, so a collection it declares belongs to
// the OWNER entity: the rows point back at it. Signum's route steps through the mixin WITHOUT adding a
// name — UserEntity + [UserContactMixin].PhoneNumbers is `auth.user_phone_numbers` — and a filtered
// index over the row's embedded element walks into it (`r.element.tag != null`).

@entity("Main", "Master")
class EcMixinOwner extends Entity {
    name: string;
}

@reflect
class EcTagsMixin extends MixinEntity {
    tags: EcMixinOwner_Tag[];
}

@reflect
class EcTagElement extends EmbeddedEntity {
    label: string;
    tag: Lite<EcTag> | null;
}

@part
@uniqueIndex<EcMixinOwner_Tag>(q(r => [r.owner, r.element.label]), q(r => r.element.tag != null))
class EcMixinOwner_Tag extends Entity {
    @backReference owner: Lite<EcMixinOwner>;
    @rowOrder rowOrder: number;
    @valueField element: EcTagElement;
}
MixinDeclarations.register(EcMixinOwner, EcTagsMixin);

describe("collections on a mixin", () => {

    test("legacy mode names it owner + collection, with no segment for the mixin", () => {
        const sb = build(sb => { sb.settings.isPostgres = true; sb.settings.legacyMode = true; });
        sb.include(EcMixinOwner as any);
        const table = sb.include(EcMixinOwner_Tag as any).table;
        assert.equal(table.name.name, "ec_mixin_owner_tags");
        const cols = Object.keys(table.columns);
        assert.ok(cols.includes("parent_id") && cols.includes("order"), cols.join(", "));
        assert.ok(!cols.some(c => /ticks/i.test(c)), cols.join(", "));
    });

    test("a filtered index walks the row's embedded element", () => {
        const sb = build(sb => { sb.settings.isPostgres = true; sb.settings.legacyMode = true; });
        sb.include(EcMixinOwner as any);
        const table = sb.include(EcMixinOwner_Tag as any).table;
        sb.complete();
        const ix = table.indexes.find((i: any) => i.unique && i.where != null);
        assert.ok(ix != null, "the filtered unique index exists");
        assert.match(ix!.where!, /^tag_id IS NOT NULL$/); // an embedded element inlines its members unprefixed
    });
});
