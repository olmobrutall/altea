import { Entity, EmbeddedEntity } from '../../data/entity';
import type { Type, View, ViewType } from '../../data/entity';
import type { Quoted } from 'quote-transformer/quoted';
import { MixinDeclarations } from '../../data/mixinDeclarations';
import type { EntityData } from '../../data/decorators';
import { getTypeInfo, enumNameOf, FieldInfo, TypeInfo, schemaForName, type PrimaryKeyType } from '../../data/reflection';
import {
    getRegisteredTypes, legacyCleanNameOf, isLegacyMode, setLegacyMode,
    cleanTypeName as registryCleanTypeName,
} from '../../data/registration';
import { AbstractDbType, IsNullable, defaultDbType, primaryKeyDbType } from './dbType';
import {
    type IColumn,
    MAX_SIZE,
    PrimaryKeyColumn,
    ValueColumn,
    ReferenceColumn,
    ImplementationColumn,
    ImplementedByAllIdColumn,
    ImplementedByAllTypeColumn,
    EmbeddedHasValueColumn,
} from './column';
import {
    Field,
    FieldPrimaryKey,
    FieldRowVersion,
    FieldValue,
    FieldEnum,
    FieldReference,
    FieldImplementedBy,
    FieldImplementedByAll,
    FieldEmbedded,
    FieldMixin,
    FieldEntityArray,
    EntityField,
} from './field';
import { NameSequence } from './nameSequence';
import { ObjectName, SchemaName, defaultSchemaName } from './objectName';
import { Schema } from './schema';
import { Table } from './table';
import { FluentInclude } from './fluentInclude';
import { SystemVersionedInfo } from './systemVersioned';
import { TableIndex, FullTextTableIndex, VectorTableIndex, attachToUniqueIndexes, generateUniqueIndexes, multiUniqueIndexes } from './tableIndex';
import { FieldRoute, accessedRoutes } from '../../data/fieldRoute';
import { StringLengthValidator } from '../../data/validators';
import { getIndexWhere } from './indexWhere';
import { EnumEntity, isEnumEntityType, getBoundEnum } from '../../data/enumEntity';
import { ImmutableEntity, assertImmutable } from '../../data/immutableEntity';
import { TypeEntity } from '../../data/typeEntity';
import type { ResetLazy } from '../../server/resetLazy';
import type { RuntimeType } from '../runtimeTypes';
import { TypeLogic } from '../typeLogic';
import type { WebBuilder } from '../webApi';
import { GlobalLazy, GlobalLazyManager } from '../globalLazy';
import { Connector } from '../connection/connector';

// Entity base fields handled specially (id, rowVersion) or excluded from the schema.
const RESERVED_FIELDS = new Set(['id', 'rowVersion', 'isNew', '_snapshot']);

function isEntityCtor(t: unknown): t is Type<Entity> {
    return typeof t === 'function' && (t === Entity || (t as { prototype?: unknown }).prototype instanceof Entity);
}

function isEmbeddedCtor(t: unknown): boolean {
    return typeof t === 'function' && (t as { prototype?: unknown }).prototype instanceof EmbeddedEntity;
}

// The raw type name of a type reference. For a closed generic, EnumEntity<Sex> →
// "Sex" (mirrors Signum's EnumEntity.Extract — the table is named after the enum);
// other generics fall back to the open class name.
function rawTypeName(type: Type<Entity> | ViewType<View>): string {
    const enumObject = getBoundEnum(type);
    if (enumObject != null)
        return enumNameOf(enumObject) ?? 'UnknownEnum';
    return (type as { name: string }).name;
}

// Logical, dialect-independent type name: strips the "Entity" / "Symbol" suffix from each
// underscore-separated segment, so part entities named `<Owner>Entity_<Field>`
// (altea's MList replacement) become `<Owner>_<Field>` (e.g.
// AwardNominationEntity_Point -> "AwardNomination_Point") and a symbol
// (TypeConditionSymbol) becomes "TypeCondition". Used for the type registry /
// serialization names and @implementedBy column names.
//
// MUST agree with `cleanTypeName` in data/registration — that one is the reflection IDENTITY, this one
// names the table and an @implementedBy column's suffix, and the two disagreeing is how a type ends up
// stored under one name and addressed by another. See there for why Entity and Symbol are stripped where
// Signum also strips Model and Embedded, and for the empty-string guard.
// An ENUM's name is taken VERBATIM — the suffix strip is about a type-kind suffix altea's own convention
// adds (BandEntity, TypeConditionSymbol), and an enum carries none, so a trailing "Entity" there is part
// of the WORD: DashboardEmbedededInEntity is "embedded in entity", and stripping it produced the table
// `dashboard_embededed_in`. Signum decides it in the same place and the same way — GenerateTableName reads
// `EnumEntity.Extract(type)?.Name` FIRST and only falls through to Reflector.CleanTypeName for a non-enum
// — and so does data/registration's cleanTypeName, which returns the registered enum name before it
// strips anything. This copy was the one that disagreed.
function cleanTypeName(type: Type<Entity> | ViewType<View>): string {
    // LEGACY MODE's name (declared with `@legacyCleanName`, or derived from `@legacyClassName`) wins here
    // too — the two disagreeing is how a type ends up stored under one name and addressed by another,
    // which the note above is about.
    const legacy = legacyCleanNameOf(type as Type<Entity>);
    if (legacy != null)
        return legacy;

    if (getBoundEnum(type) != null)
        return rawTypeName(type);

    return rawTypeName(type).split('_').map(s => {
        const stripped = s.replace(/(Entity|Symbol|RowModel)$/, '');
        return stripped === '' ? s : stripped;
    }).join('_');
}

// PascalCase -> snake_case (ported from Signum's NaturalLanguageTools.PascalToSnake).
function pascalToSnake(value: string): string {
    return value
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .toLowerCase();
}

// Capitalise the first letter — turns altea's camelCase field name into the PascalCase
// segment Signum builds column names from (`sex` → `Sex`, `bonusTrack` → `BonusTrack`).
function cap(value: string): string {
    return value.length === 0 ? value : value[0].toUpperCase() + value.slice(1);
}

// Physical table name (mirrors Signum's GenerateTableName, adapted). SQL Server
// keeps the PascalCase clean name (segments joined by "_"): AwardNomination_Point.
// Postgres snake-cases each segment and joins them with a DOUBLE underscore, so
// the owner/part boundary stays legible against the single underscores inside a
// snaked segment: award_nomination__points.
//
// LEGACY MODE joins with a SINGLE underscore instead (award_nomination_points), which is what Signum
// names the same table — its MList table is one name, so there is no owner/part boundary to keep
// legible. See SchemaSettings.legacyMode.
function physicalTableName(type: Type<Entity>, isPostgres: boolean, legacyMode: boolean): string {
    const clean = cleanTypeName(type);
    return isPostgres ? clean.split('_').map(pascalToSnake).join(legacyMode ? '_' : '__') : clean;
}

// LEGACY MODE, the second rule (see SchemaSettings.legacyMode). Signum names an MList table after the
// OWNER's table plus the COLLECTION PROPERTY — `GenerateTableNameCollection` is literally
// `table.Name.Name + "_" + name` — where altea names a `@part` row table after the ROW ENTITY:
// `UserQueryEntity_Column` → `user_query_column` against Signum's `user_query_columns`. One table, two
// spellings, and the difference is not pluralization (`territories` is not `territory` + "s"): Signum's
// half of the name is the COLLECTION's own name, which nothing in the row type records.
//
// So resolve it the way Signum composes it — walk to the owner through the row's `@backReference`, find
// the ARRAY field on the owner that holds this row type, and hang it off the OWNER's table name. That
// last step goes through `settings.tableName`, so it recurses (a part row may itself own a part
// collection: dashboard → parts → …, Signum's `token_equivalence_group_token_equivalences`) and an app
// that overrode `tableName` still has its override respected, exactly as Signum reads `table.Name.Name`.
//
// Returns undefined when this is not a collection row — a 1-1 `@part` reference has no MList table in
// Signum, so there is no legacy name to match and the caller keeps altea's own.
function legacyCollectionTableName(type: Type<Entity>, settings: SchemaSettings): string | undefined {
    const owned = mlistRowOwner(type);
    if (owned == null)
        return undefined;

    // Signum builds this half from the NameSequence accumulated down the PROPERTY ROUTE, so a
    // collection declared inside an EMBEDDED contributes both members: ApplicationConfiguration +
    // AzureAD + RoleMapping → `application_configuration_azure_ad_role_mapping`.
    const memberName = owned.members.map(cap).join('_');
    return settings.tableName(owned.owner) + '_'
        + (settings.isPostgres ? memberName.split('_').map(pascalToSnake).join('_') : memberName);
}

/**
 * Is this `@part` row altea's stand-in for a Signum MLIST TABLE, and if so whose? — the owner plus the
 * COLLECTION member that holds it.
 *
 * The distinction matters beyond naming, which is why it is a predicate of its own: an MList table is not
 * an entity in Signum at all (no Ticks, its back reference is always `ParentID`, its value column is named
 * after the element TYPE), whereas a `@part` row that stands in for a real Signum ENTITY is an ordinary
 * table (it has a Ticks, and its columns are named after its fields). altea spells both `@part`, so the
 * question has to be asked structurally: a row REACHED THROUGH AN OWNER'S ARRAY is a collection row —
 * unless it is marked `@legacyTableName({ wasVirtualMList: true })`, which says Signum modelled it as a
 * standalone Entity behind a virtual MList (RuleTypeConditionEntity, TokenEquivalenceGroup).
 *
 * Both halves are load-bearing, and each is wrong alone: `UserQueryPartEntity` is a `@part` reached by a
 * single reference, so it is an entity; `OrderLineEntity` carries a standalone NAME but is reached through
 * `OrderEntity.details`, so it is an MList row (Signum's `order_details`).
 */
function mlistRowOwner(type: Type<Entity>): { owner: Type<Entity>; members: string[] } | undefined {
    const info = getTypeInfo(type as object);
    if (info == null || info.legacyWasVirtualMList)
        return undefined;

    const backReference = info.backReferenceField;
    if (backReference == null)
        return undefined;

    const owner = backReferenceOwner(backReference);
    if (!isEntityCtor(owner))
        return undefined;

    const ownerInfo = getTypeInfo(owner);
    if (ownerInfo == null)
        return undefined;

    const members = collectionRoute(ownerInfo, type, new Set())
        ?? mixinCollectionRoute(owner as Type<Entity>, type);
    return members == null ? undefined : { owner: owner as Type<Entity>, members };
}

/**
 * A collection declared on a MIXIN of the owner: its rows point back at the OWNER entity (a mixin has no id
 * of its own), and Signum's route steps through the mixin without adding a name — UserEntity +
 * [UserContactMixin].PhoneNumbers is `user_phone_numbers`, not `user_user_contact_mixin_phone_numbers`.
 */
function mixinCollectionRoute(owner: Type<Entity>, type: Type<Entity>): string[] | undefined {
    for (const mixin of MixinDeclarations.getMixins(owner)) {
        const mixinInfo = getTypeInfo(mixin);
        const route = mixinInfo == null ? undefined : collectionRoute(mixinInfo, type, new Set());
        if (route != null)
            return route;
    }
    return undefined;
}

/**
 * The member path from an owner type down to the collection field holding `type` — `["details"]` for a
 * plain collection, `["azureAD", "roleMappings"]` for one declared inside an EMBEDDED.
 *
 * An embedded is FLATTENED onto its owner's row, so a collection declared inside one belongs to the
 * owner just as a top-level collection does (its `@backReference` points at the owner ENTITY — an
 * embedded has no id to point at). Signum models the same shape as an MList table hanging off a nested
 * PropertyRoute, which is why the path — not just the last member — is what names the table.
 */
function collectionRoute(ownerInfo: TypeInfo, type: Type<Entity>, seen: Set<unknown>): string[] | undefined {
    for (const [name, f] of Object.entries(ownerInfo.fields)) {
        if (f.array === true) {
            if (f.getFunction() === type)
                return [name];
            continue;
        }
        const embedded = f.getFunction();
        if (embedded == null || !isEmbeddedCtor(embedded) || seen.has(embedded))
            continue;
        const embeddedInfo = getTypeInfo(embedded);
        if (embeddedInfo == null)
            continue;
        seen.add(embedded);
        const inner = collectionRoute(embeddedInfo, type, seen);
        if (inner != null)
            return [name, ...inner];
    }
    return undefined;
}

/**
 * The entity a `@backReference` points at — normally the field's own declared type.
 *
 * A back reference may instead be declared `@implementedBy(() => [])` and widened by the application
 * (`decorateField(…, implementedBy(…))`), which is what a row type in a FRAMEWORK package needs when its owner is an
 * APP entity it must not name — the accommodation `ChangeLogViewLogEntity.user` already uses. It then
 * resolves to the single implementation: a `@part` row is one TABLE keyed by ONE back reference, so two
 * owners is not a shape it can have (and zero means the app forgot to widen it). Either way
 * `validateEntityArray` is what reports the mistake, with the route.
 */
function backReferenceOwner(fi: FieldInfo): unknown {
    if (fi.implementations == null)
        return fi.getFunction();
    if (fi.implementations.kind !== 'implementedBy')
        return undefined;
    const types = fi.implementations.types();
    return types.length === 1 ? types[0] : undefined;
}

/** The clean name of the type a field is DECLARED as (`Lite<Entity>` → "Entity"), for the one rule that
 *  needs the declaration rather than the resolved implementations — see legacyMListColumnBase. */
function cleanNameOfDeclaredType(fi: FieldInfo): string | undefined {
    const declared = fi.getTypeName();
    return declared == null ? undefined : declared.split('_').map(s => s.replace(/(Entity|Symbol)$/, '') || s).join('_');
}

function makeGetter(name: string): (entity: any) => unknown {
    return (entity: any) => entity[name];
}

/**
 * The DB-side generator a GUID primary key defaults to — Signum's `PrimaryKeyAttribute.IdentityBehaviour`
 * setter (which assigns `NEWID()` / `uuidv7()`) plus the fallback in `DbTypeAttribute.GetDefault`.
 *
 * PostgreSQL takes **`uuidv7()`**, native from 18 and TIME-ORDERED: a v7 key carries its timestamp in the
 * high bits, so inserts land at the end of the index instead of scattering across it the way a random v4
 * key does. Where the server is older there is no `uuidv7()`, so it falls back to Signum's previous
 * default, `uuid_generate_v1()` — also time-ordered, but from the uuid-ossp EXTENSION, which is why it is
 * not the first choice. An UNKNOWN server version reads as modern, exactly as Signum's
 * `PostgresVersion == null || Major >= 18` does.
 *
 * SQL Server keeps Signum's `NEWID()`; `NEWSEQUENTIALID()` is its time-ordered generator and altea offers
 * it through the `uuid7` key type, which Signum has no counterpart for.
 *
 * NOTE this reads the AMBIENT connector, so it depends on the connector existing before the schema is
 * built — which it does, every host sets `Connector.default` first. With no connector at all (an offline
 * schema build in a test) it answers as modern for the same reason an unknown version does.
 */
export function guidKeyDefault(isPostgres: boolean, pkType: PrimaryKeyType | undefined): string {
    if (!isPostgres)
        return pkType === 'uuid7' ? 'NEWSEQUENTIALID()' : 'NEWID()';

    return Connector.default?.supportsUuidV7 !== false ? 'uuidv7()' : 'uuid_generate_v1()';
}

// Width of the enum table's `name` column. Signum declares it as `[ToStringColumn(Name = "Name",
// Nullable = false)]` on `EnumEntity<T>` with NO explicit size, so it takes the default string size, which
// is 200 (SchemaSettings' NVarChar/Varchar entry) — hence 200 here, not a rounder-looking 100. Every enum
// table in the application has this column, so getting it wrong diverges from a Signum database 69 times
// over.
const ENUM_NAME_SIZE = 200;

// Signum's per-provider default column sizes (SchemaSettings.defaultSizeSqlServer /
// defaultSizePostgreSql), keyed by the DIALECT TYPE NAME because that is what altea's AbstractDbType
// stores where Signum stores a SqlDbType / NpgsqlDbType enum member. These are why an unadorned
// `string` field is `nvarchar(200)` in a Signum database rather than `nvarchar(MAX)` — the width is a
// DEFAULT, not an absence, and anything wider has to say so with `@stringLengthValidator` or
// `@column({ size })`. A type absent from its provider's table takes no size at all: `text` is already
// unbounded, and PostgreSQL has no `varbinary` (its `bytea` is short-circuited in getSqlSize).
const DEFAULT_SIZE_SQL_SERVER: Record<string, number> = {
    nvarchar: 200,
    varchar: 200,
    // Signum's `int.MaxValue` → varbinary(MAX). Without it a bare `varbinary` means varbinary(1) in
    // SQL Server, which silently truncates every blob to one byte.
    varbinary: MAX_SIZE,
    binary: 8000,
    char: 1,
    nchar: 1,
};

const DEFAULT_SIZE_POSTGRES: Record<string, number> = {
    varbit: 200,
    varchar: 200,
    char: 1,
};

/**
 * A value column's SIZE, in Signum's own order of preference (`SchemaSettings.GetSqlSize`):
 *
 *  1. an explicit `@column({ size })` — its `[DbType(Size = …)]` — always wins;
 *  2. otherwise, for a string column, `@stringLengthValidator({ max })`, because a property's maximum
 *     length is a fact about the value, and stating it once should also size its storage. This is the
 *     half altea was missing: the validator sized nothing, so every string rendered unbounded, and
 *     `nvarchar(MAX)` cannot be an index key column — which made `TypeEntity.tableName` / `cleanName`
 *     (both `@uniqueIndex`) ungenerable on SQL Server;
 *  3. otherwise the per-provider default above.
 *
 * Two details carried over verbatim. `Max = -1` means "unbounded" in Signum and answers `int.MaxValue`;
 * altea's equivalent sentinel is {@link MAX_SIZE}, which happens to be -1 as well, so the validator's own
 * value passes straight through. And PostgreSQL `bytea` short-circuits to NO size before anything else —
 * `bytea(128)` is a syntax error, so even an explicit `@column({ size })` must not reach the renderer.
 *
 * DIVERGENCE: Signum gates the validator lookup on `route.Type == typeof(string)`; altea gates it on the
 * resolved column being a string type instead. altea's object model has no separate Guid type — a `uuid`
 * field is a `string` with a branded kind — so the CLR question has no answer here, and the column's own
 * type is both the closer question and the safer one.
 */
function getSqlSize(fi: FieldInfo | undefined, dbType: AbstractDbType, isPostgres: boolean): number | undefined {
    if (isPostgres && dbType.postgres.toLowerCase() === 'bytea')
        return undefined;

    if (fi?.columnOptions?.size != null)
        return fi.columnOptions.size;

    if (fi != null && dbType.isString()) {
        // The PRESENCE of the validator decides, not whether it names a max. Signum's `Max` is an `int`
        // that DEFAULTS TO -1 (`int max = -1;`), and `GetSqlSize` reads `sla.Max == -1 ? int.MaxValue`,
        // so `[StringLengthValidator(MultiLine = true)]` with no Max means an UNBOUNDED column there.
        // Reading `options.max` and falling through when it is absent made 39 such fields — a BPMN
        // diagram, a SQL migration script, a JSON view tree, an e-mail body — take the 200-character
        // default instead.
        const sla = fi.validators.find(v => v instanceof StringLengthValidator) as StringLengthValidator | undefined;
        if (sla != null)
            return sla.options.max == undefined || sla.options.max === MAX_SIZE ? MAX_SIZE : sla.options.max;
    }

    const defaults = isPostgres ? DEFAULT_SIZE_POSTGRES : DEFAULT_SIZE_SQL_SERVER;
    return defaults[(isPostgres ? dbType.postgres : dbType.sqlServer).toLowerCase()];
}

// Tunables for table/column generation. Sensible defaults; override per app.
export class SchemaSettings {
    schemaName: SchemaName = defaultSchemaName;
    primaryKeyDbType: AbstractDbType = new AbstractDbType('int', 'int4');
    rowVersionDbType: AbstractDbType = new AbstractDbType('bigint', 'int8');
    // Drives dialect-specific physical naming (snake_case for Postgres). Set from
    // the bound connector before the schema is built.
    isPostgres = false;

    // COMPATIBILITY with a database generated by Signum: name and shape things the way Signum does,
    // wherever altea's own convention would otherwise diverge for no reason but taste. A `terminal sync`
    // against such a database then reads as a MIGRATION (the model differences) instead of a rebuild
    // (every table renamed), which is what makes migrating an application — or running both against one
    // database — practical.
    //
    // Like `isPostgres`, it is a SCHEMA-BUILD choice the APP makes before including any table, and the app
    // is what knows where the answer comes from (eastwind reads a `LegacyMode` environment variable in its
    // Starter, beside `isPostgres`). The default is altea's own naming.
    //
    // Every legacy accommodation is gated on THIS flag, never on a second one of its own. The rules it
    // covers — naming, table shape, DDL, and the stored values it makes altea READ more forgivingly —
    // are inventoried in port/LegacyMode.md, which is also where to add one.
    //
    // An accessor over the DATA layer's flag, so the `@legacy*` NAMES (which both tiers resolve, and
    // which a client therefore has to be able to turn on without a schema) are the same one switch.
    //
    // That flag is process-global — `cleanTypeName` answers with no schema in hand — so STARTING a schema
    // build clears it: a build that says nothing about legacy mode gets altea's own names, whatever the
    // build before it in this process asked for.
    constructor() { setLegacyMode(false); }

    get legacyMode(): boolean { return isLegacyMode(); }
    set legacyMode(value: boolean) { setLegacyMode(value); }

    // Signum's ImplementedByAllPrimaryKeyTypes: an @implementedByAll reference gets one id
    // column per entry (named `<Field>ID_<name>`), since its target can be any entity and
    // entities may have different PK types. `pkType` links each column to the entity PK
    // type it serves.
    //
    // {int} is the DEFAULT, as in Signum, and an app ADDS what its own model needs — Southwind's
    // `ImplementedByAllPrimaryKeyTypes.Add(typeof(Guid))`, eastwind's `implementedByAllPkType("uuid")`.
    // It used to default to all three, which put a dead `_Int64` column on all ~150 @implementedByAll
    // fields in a workspace where nothing declares a `long` key: the cost of an unused entry is a column
    // per field, so the list belongs to whoever knows the model.
    implementedByAllPrimaryKeyTypes: { pkType: PrimaryKeyType, name: string, dbType: AbstractDbType }[] = [
        { pkType: 'int', name: 'Int32', dbType: new AbstractDbType('int', 'int4') },
    ];

    /** Add a PK type an @implementedByAll reference of this schema may point at (Signum's
     *  `ImplementedByAllPrimaryKeyTypes.Add`). Idempotent, so an app and a module may both ask. */
    implementedByAllPkType(pkType: PrimaryKeyType): void {
        if (this.implementedByAllPrimaryKeyTypes.some(t => t.pkType === pkType))
            return;
        const known = {
            int: { pkType, name: 'Int32', dbType: new AbstractDbType('int', 'int4') },
            long: { pkType, name: 'Int64', dbType: new AbstractDbType('bigint', 'int8') },
            uuid: { pkType, name: 'Guid', dbType: new AbstractDbType('uniqueidentifier', 'uuid') },
            uuid7: { pkType, name: 'Guid', dbType: new AbstractDbType('uniqueidentifier', 'uuid') },
        } as const;
        const entry = known[pkType as keyof typeof known];
        if (entry == null)
            throw new Error(`implementedByAllPkType: '${pkType}' is not a primary key type.`);
        this.implementedByAllPrimaryKeyTypes.push(entry);
    }

    tableName(type: Type<Entity>): string {
        if (this.legacyMode) {
            const info = getTypeInfo(type as object);

            // A declared Signum NAME wins over both derived rules — the type is simply called something
            // else there (@legacyTableName("WordTemplate")).
            if (info?.legacyTableName != null)
                return this.isPostgres ? pascalToSnake(info.legacyTableName) : info.legacyTableName;

            // `wasVirtualMList` says Signum has NO MList table for the collection holding this type, so
            // the owner-plus-collection rule stands down and the ordinary derived name — which is what
            // Signum names the ENTITY's own table — is right.
            if (!info?.legacyWasVirtualMList) {
                const collection = legacyCollectionTableName(type, this);
                if (collection != null)
                    return collection;
            }
        }
        return physicalTableName(type, this.isPostgres, this.legacyMode);
    }

    // The schema a type's table lands in. Defaults to `schemaName` (the connection's current schema),
    // but a type covered by a `setDefaultDatabaseSchema(...)` declaration uses that — folder-scoped, so a
    // whole package (or a sub-folder within it) groups into one schema without annotating each entity.
    // `@tableName` still overrides the full object name for individual types (views, temp tables).
    //
    // Enum tables: `EnumEntity.typeFor(x)` is an ANONYMOUS class (`type.name === ""`), so resolving by
    // `type.name` would never match a scope — and must NOT fall back to EnumEntity's own file (which lives
    // in @altea/altea/data). Instead resolve by the ENUM's registered name (e.g. "OrderState"), so the enum
    // lands in the schema of the package it is DEFINED in, exactly like the table name is derived.
    // The DECLARED name is logical and camelCase (`userAssets`), and is dialect-mapped like every other
    // physical name — `user_assets` on Postgres, `userAssets` on SQL Server. Signum does the same
    // (`Idiomatic(att.SchemaName)`); without it a Postgres schema would be created case-sensitively as
    // "userAssets" and never match the `user_assets` a Signum-generated database has.
    schemaForType(type: Type<Entity>): SchemaName {
        // LEGACY MODE: an MList table follows its OWNER's schema, whatever package the element type is
        // declared in — Signum's `GenerateTableNameCollection` takes `table.Name.Schema` from the owner
        // and never asks where the element came from, because an MList table is not a type there at all.
        // It only shows where the two differ: `AzureADRoleMappingEmbedded` is declared in the auth-azuread
        // assembly (schema `auth`) but held by the app's own ApplicationConfiguration, so Signum's table
        // is `public.application_configuration_azure_ad_role_mapping`. Recurses through this same method,
        // like the NAME half in `tableName` → legacyCollectionTableName.
        if (this.legacyMode) {
            const owned = mlistRowOwner(type);
            if (owned != null)
                return this.schemaForType(owned.owner);
        }

        const enumObject = getBoundEnum(type);
        const name = enumObject != null ? (enumNameOf(enumObject) ?? type.name) : type.name;
        const schema = schemaForName(name);
        if (!schema)
            return this.schemaName;
        return new SchemaName(this.isPostgres ? pascalToSnake(schema) : schema, this.schemaName.database);
    }

    // Signum's `Schema.Settings.FieldAttributes(route).Add(new IgnoreAttribute())`: a field that IS mapped in
    // general but must emit NO column at ONE property route. `@column(false)` cannot express this — it is
    // per-CLASS, and a SHARED embedded (or a mixin declared on one) is exactly where the two differ:
    // BigStringEmbedded keeps its text in the row at one route and in a file at another, so whichever column
    // is unused has to disappear per route, not per class.
    //
    // Keyed by the route's one spelling (FieldRoute.toString), but set and asked through the route itself. A
    // mixin field is reached through its explicit mixin step, as in Signum's `route.Add(typeof(TheMixin))`.
    private readonly ignoredFieldRoutes = new Set<string>();

    /**
     * Emit no column for ONE field route: `ignoreFieldRoute(ExceptionEntity, e => e.stackTrace.text)`, or a
     * route built from another (`ignoreFieldRoute(route.addMixin(BigStringMixin).add("file"))`, as
     * BigStringLogic does per BigString). Must be called BEFORE the root type is included (Signum has the same
     * ordering rule).
     */
    ignoreFieldRoute<T extends Entity>(type: Type<T>, selector: Quoted<(entity: T) => unknown>): void;
    ignoreFieldRoute(route: FieldRoute): void;
    ignoreFieldRoute(typeOrRoute: Type<Entity> | FieldRoute, selector?: Quoted<(entity: any) => unknown>): void {
        const route = typeOrRoute instanceof FieldRoute ? typeOrRoute : FieldRoute.from(typeOrRoute, selector!);
        this.ignoredFieldRoutes.add(route.toString());
    }

    isIgnoredFieldRoute(route: FieldRoute): boolean {
        return this.ignoredFieldRoutes.size > 0 && this.ignoredFieldRoutes.has(route.toString());
    }
}

/**
 * The facets a `@part` row takes from the entity that owns it, rather than restating on itself.
 *
 * Both are properties of the AGGREGATE, not of the row: a part's EntityData says how the owner's data is
 * classified, and whether its rows are versioned says whether the owner's history is complete. A part row
 * is only ever reached and saved through its owner, so declaring either on the part would be a second
 * place for them to disagree. `SchemaBuilder.include` stamps them; see it for the Signum correspondence.
 */
export interface InheritedByPart {
    entityData?: EntityData;
    /** Whether the OWNER is versioned — not the owner's config, whose names are per-table. */
    systemVersioned?: boolean;
}

// Walks reflected entity metadata to build an in-memory Schema (Tables →
// Columns). Mirrors Signum's SchemaBuilder, minus MList: collections are either
// entity back-references (FieldEntityArray, zero columns) or rejected.
export class SchemaBuilder {
    readonly schema = new Schema();

    // Signum's SchemaBuilder.NotDefined guard (Include.cs), inverted to read naturally as an early-return:
    // a logic's `start(sb)` opens with `if (sb.alreadyDefined(start)) return;` so re-including the module is
    // idempotent (its generate/sync/initialize hooks are pushed exactly once). The key is any stable token —
    // the start function itself is the obvious choice. Returns false + registers the key on first call.
    private readonly definedKeys = new Set<unknown>();
    alreadyDefined(key: unknown): boolean {
        if (this.definedKeys.has(key))
            return true;
        this.definedKeys.add(key);
        return false;
    }

    // Signum's swappable `SchemaBuilder.GlobalLazyManager`. altea-cache replaces it so a global lazy over
    // CACHED types is invalidated by the cache's own invalidation events (which include one broadcast from
    // another process) instead of this process's save/DML events. Must be swapped before the first
    // `globalLazy` registration (Signum's AsserNotUsed).
    globalLazyManager: GlobalLazyManager = new GlobalLazyManager();

    switchGlobalLazyManager(manager: GlobalLazyManager): void {
        this.globalLazyManager.assertNotUsed();
        this.globalLazyManager = manager;
    }

    // Signum's `sb.GlobalLazy(factory, new InvalidateWith(typeof(X), …))`: a process-wide cache reset
    // whenever any `invalidateWith` type CHANGES (saved, deleted, or mutated by set-based DML). altea's
    // ResetLazy is ASYNC (no sync DB), so this returns a `ResetLazy<T>` holding the RESOLVED value —
    // concurrent readers share one in-flight load and `reset()` drops it (the next read re-invokes the
    // factory). Read it via `await lazy.value()`.
    //
    // Both halves belong to the MANAGER (Signum's GlobalLazy<T>): `onLoad` runs inside the factory before
    // it reads (the cache manager loads every dependency there), `attachInvalidations` wires the reset.
    // The factory itself runs in global execution mode + an independent transaction — see
    // GlobalLazy.withoutInvalidations, which also registers the lazy for statistics / resetAll.
    //
    // `runtimeType` makes the cache readable from inside a QUERY through `.$v` — see
    // GlobalLazy.withoutInvalidations.
    globalLazy<T>(factory: () => Promise<T>, options: { invalidateWith: Type<Entity>[], useBaseImplementation?: boolean, name?: string, runtimeType?: () => RuntimeType }): ResetLazy<T> {
        const lazy = GlobalLazy.withoutInvalidations<T>(async () => {
            await this.globalLazyManager.onLoad(this, options);
            return await factory();
        }, { name: options.name ?? options.invalidateWith.map(t => t.name).join(", "), schema: this.schema, runtimeType: options.runtimeType });

        this.globalLazyManager.attachInvalidations(this, options, () => lazy.reset());

        return lazy;
    }

    // The typed Express wrapper that *Server modules register their HTTP API on (Signum's
    // SchemaBuilder.WebServerBuilder). NULLABLE + initialized FROM THE OUTSIDE: a web host
    // (Southwind.Server-style) assigns it (`sb.webBuilder = new WebBuilder(express())`); a terminal /
    // CLI / test build (Southwind.Terminal-style) leaves it undefined. So each logic guards:
    //   if (sb.webBuilder) OrderServer.start(sb.webBuilder);
    webBuilder?: WebBuilder;

    constructor(public readonly settings: SchemaSettings = new SchemaSettings()) {
        // Signum calls TypeLogic.Start first thing in the Starter — the type↔id caches are foundational and
        // every other module's Schema.Initializing handler depends on them. altea does it here, at schema
        // construction, so TypeLogic.load is registered on `schema.initializing` BEFORE any module's start()
        // pushes its own hook (TypeLogic.start asserts the list is empty). The caches are lazy, so this needs
        // no included tables yet.
        TypeLogic.start(this.schema);
    }

    // `inherited` is set only on the recursive includes SchemaBuilder issues while completing a table
    // (see generateField): a "Part" carries what its OWNER decided, for the two facets a part row has no
    // business restating — its EntityData and whether its rows are versioned. It inherits them from the
    // FIRST entity that includes it; the public/root include leaves it undefined. Because an
    // already-included table short-circuits at the top, "first includer wins" falls out naturally.
    /**
     * Give every `@part` still without an EntityData the one its OWNER has — see the call in `complete`.
     *
     * The owner is found from REFLECTION rather than from the built fields: an `@implementedBy` the app
     * widened is a list on the FieldInfo, which is exactly the case `include` could not see, and the
     * physical field for it may not name the part at all. A `@backReference` is skipped — that is the
     * child pointing UP, the reverse of ownership.
     */
    private propagatePartEntityData(): void {
        const types = [...this.schema.tables.keys()].filter(t => typeof t === "function");
        for (let pass = 0; pass < types.length; pass++) {
            let changed = false;
            for (const owner of types) {
                const ownerTi = getTypeInfo(owner);
                if (ownerTi?.entityData == null)
                    continue;
                for (const fi of Object.values(ownerTi.fields)) {
                    if (fi.isBackReference)
                        continue;
                    for (const target of fi.typeInfos()) {
                        if (target.entityKind !== "Part" || target.entityData != null)
                            continue;
                        target.entityData = ownerTi.entityData;
                        changed = true;
                    }
                }
            }
            if (!changed)
                break;
        }

        // A part NOTHING references falls back to "Master". Two of the 120 are like that, and Signum
        // declares both `[EntityKind(Part, EntityData.Master)]` for the same reason: `HelpImageEntity` is
        // reached from inside HTML text by id, not by a field, and `UserTreePartEntity` is a dashboard
        // part no application has widened `PanelPartEmbedded.content` with. Neither has an owner to ask.
        //
        // A default rather than a throw, because the alternative is worse in both directions: the throw
        // would make an unreferenced part a BOOT failure for a facet nothing in altea reads yet (it is
        // Signum-parity metadata — the sync and the schema map use it there), and re-admitting an argument
        // to say it would put the derived value back in the hands of the 118 that must not restate it.
        for (const type of types) {
            const ti = getTypeInfo(type);
            if (ti != null && ti.entityKind === "Part" && ti.entityData == null)
                ti.entityData = "Master";
        }
    }

    include<T extends Entity>(type: Type<T>, inherited?: InheritedByPart): FluentInclude<T> {
        const entityType = type;
        const existing = this.schema.tables.get(entityType);
        if (existing != null) {
            // A part's EntityData comes from its owner and is never declared, so it has to be filled
            // whenever an owner turns up — not only on the FIRST include. Three parts are reached through
            // an `@implementedBy(() => [])` the APP widens (a template attachment, a help image, a tree
            // dashboard part), and their own module includes them before the owner's module runs: the
            // owner's pass then found the table already there and returned above, leaving them with no
            // data at all. Filling only what is still missing keeps "first owner wins" and makes the
            // answer independent of module order, which is what it has to be — nothing declares it.
            //
            // Only the DATA. `systemVersioned` is a shape decision `completeTable` has already acted on by
            // now, so stamping it here would record a fact the table does not have; a part that needs it
            // must be reached by its owner first, which every ARRAY-held part is by construction.
            const ti = getTypeInfo(type);
            if (ti != null && ti.entityKind === "Part" && ti.entityData == null && inherited?.entityData != null)
                ti.entityData = inherited.entityData;
            return new FluentInclude<T>(existing, type, this);
        }

        const name = new ObjectName(this.settings.tableName(entityType), this.settings.schemaForType(entityType));
        const table = new Table(entityType, name);
        // Carry the dialect (and the Signum-compatibility flag beside it) so withIndex can render a
        // filtered predicate to SQL at registration.
        table.isPostgres = this.settings.isPostgres;
        table.legacyMode = this.settings.legacyMode;

        // Register before completing so recursive / cyclic includes (self-FKs,
        // mutual references) resolve to this in-progress table.
        this.schema.tables.set(entityType, table);
        const clean = cleanTypeName(type);
        this.schema.typeToName.set(entityType, clean);
        this.schema.nameToType.set(clean, entityType);

        // Part inheritance — stamped BEFORE completeTable, for two reasons: applySystemVersioning runs
        // inside it, and this Part's own sub-parts inherit both facets transitively when generateField
        // recurses into them below (it reads the EFFECTIVE values back off the TypeInfo).
        const ti = getTypeInfo(type);
        if (ti != null && ti.entityKind === "Part") {
            if (ti.entityData == null && inherited?.entityData != null)
                ti.entityData = inherited.entityData;
            // Signum's SchemaBuilder.cs: `Settings.TypeAttribute<SystemVersionedAttribute>(table.Type) !=
            // null ? new SystemVersionedAttribute() : null` — the MList table of a versioned entity is
            // versioned too. A `@part` row IS that MList table when it is reached through an owner's
            // ARRAY, and stands in for a Signum EMBEDDED when reached through a single reference — whose
            // columns live in the owner's own row, and are therefore versioned there by construction.
            // Either way the part holds part of the owner's state, so it follows the owner.
            //
            // A FRESH default config, never the owner's: every name on it (history table, period column)
            // is per-TABLE, so copying them would point this part's history at the owner's table — which
            // is why Signum constructs a default attribute instead of reusing the owner's. A part that
            // declares its own @systemVersioned keeps it: that is Signum's per-route FieldAttribute form.
            if (ti.systemVersioned == null && inherited?.systemVersioned)
                ti.systemVersioned = {};
        }

        // Signum's ImmutableEntity.PreSaving override: a saved row of an immutable type may not be
        // re-saved with its own columns changed. Signum writes it ON the base class, so a subclass gets
        // the guarantee by deriving; altea has no entity-level PreSaving (it is a schema event), so this
        // is the one place that sees every included type and can say the same thing once. Registered
        // FIRST for the type, i.e. before whatever its own module hangs on preSaving — which is fine
        // because the check reads the change DIFF, and a handler that recomputes a derived value from
        // unchanged inputs (FileEntity's hash) writes the same value back either way.
        if (type.prototype instanceof ImmutableEntity)
            this.schema.entityEvents(type).preSaving.push(e => assertImmutable(e as unknown as ImmutableEntity));

        this.completeTable(table, type);
        return new FluentInclude<T>(table, type, this);
    }

    // Validates cross-table back-references once every table is present. Call
    // after the final include().
    complete(): void {
        // The TypeEntity system table is always part of the schema (it backs the
        // type↔id mapping), even when no @implementedByAll field referenced it.
        this.include(TypeEntity);

        // Collected so one build reports EVERY unclassified entity at once, not just the first.
        const missingKind: string[] = [];
        // A part's EntityData is the OWNER's and is never declared, so before asking whether every table
        // has one, propagate it from every owner the schema now knows about.
        //
        // `include` fills it as it recurses, which covers a part reached through a field the owner
        // DECLARES. It does not cover a part reached through an `@implementedBy(() => [])` the APP widens
        // — a template attachment, a help image, a tree dashboard part — because the widening runs after
        // the owner's table was completed against an empty list, so the owner never included them at all.
        // Only now is the whole model known, which is what makes this the place to ask.
        //
        // Repeated until nothing changes, so it also crosses a chain of parts whatever order the owners
        // happen to sit in.
        this.propagatePartEntityData();

        const missingData: string[] = [];
        for (const table of this.schema.tables.values()) {
            this.validateEntityArrays(table, table.fields);
            for (const mixin of Object.values(table.mixins))
                this.validateEntityArrays(table, mixin.fields);

            // Every schema entity must be classified via @entity(kind, data): @reflect is only for
            // ModelEntity / View / mixins / embeddeds, never a real table. Framework-seeded tables (the
            // enum tables + every @entity("SystemString") — TypeEntity and the symbol tables) are managed
            // internally and exempt.
            const ti = getTypeInfo(table.type);
            const isSeeded = isEnumEntityType(table.type) || ti?.entityKind === "SystemString";
            if (!isSeeded) {
                if (ti?.entityKind == null)
                    missingKind.push(cleanTypeName(table.type));
                // EntityData: explicit for most kinds; a "Part" may instead inherit it from the first
                // entity that includes it (done in include()). Undetermined means neither happened.
                else if (ti.entityData == null)
                    missingData.push(cleanTypeName(table.type));
            }
        }
        if (missingKind.length > 0)
            throw new Error(`Schema entities without an EntityKind: ${missingKind.join(', ')}. A schema entity must be decorated @entity(kind, data); @reflect is only for ModelEntity / View / mixins / embeddeds.`);
        if (missingData.length > 0)
            throw new Error(`Schema entities without an EntityData: ${missingData.join(', ')}. Pass it to @entity(kind, data); a "Part" may inherit it from the first entity that includes it, but none did here.`);

        // TypeLogic.start (type↔id caches + row-seeding generate/sync steps + the Schema.Initializing load
        // hook) already ran in the constructor — foundational, so it precedes every module's initializing
        // hook (Signum calls TypeLogic.Start first). Nothing type-id-related is deferred to complete().

        // A clean name is IDENTITY (the `basics.type` row, the `$type` discriminator, a query's key), and
        // two suffixes can now produce the same one: `FooEntity` and `FooRowModel` both clean to `Foo`.
        // That is harmless where the entity is ABSTRACT — its clean name is inert, which is exactly what
        // lets `CustomerRowModel` be the query Signum calls `Customer` — and a real conflict otherwise, so
        // the check is over the types that HAVE a table. Here rather than in the registry because only
        // now is it known which types those are.
        const byClean = new Map<string, string>();
        for (const type of this.schema.tables.keys())
            if (typeof type === "function")
                byClean.set(cleanTypeName(type as Type<Entity>), type.name);
        for (const ctor of getRegisteredTypes()) {
            if (!ctor.name.endsWith("RowModel"))
                continue;
            const taken = byClean.get(registryCleanTypeName(ctor));
            if (taken != null)
                throw new Error(`'${ctor.name}' and '${taken}' both have the clean name`
                    + ` '${registryCleanTypeName(ctor)}', which is identity — a query key, a $type discriminator.`
                    + ` Rename one: only an ABSTRACT entity may share a clean name with a row model.`);
        }

        // After every include, because a fluent `withUniqueIndex` is attached to as well (Signum computes
        // the whole list lazily, in Table.GeneratAllIndexes).
        for (const table of this.schema.tables.values()) {
            const attached = [table.fields, ...Object.values(table.mixins).map(m => m.fields)]
                .flatMap(fields => Object.values(fields))
                .filter(ef => ef.fieldInfo.attachToUniqueIndexes)
                .flatMap(ef => ef.field.columns());
            table.indexes = attachToUniqueIndexes(table.indexes, attached);
        }

        // Signum's `Schema.SchemaCompleted` — every table is now included, so a module that needs the WHOLE
        // schema (altea-cache: which tables a cached one depends on) can finish wiring. Still NO database
        // access here; that belongs in `initializing`.
        this.schema.onSchemaCompleted();
    }

    private completeTable(table: Table, type: Type<Entity>): void {
        const typeInfo = getTypeInfo(type);
        if (typeInfo == null)
            throw new Error(`Type '${rawTypeName(type)}' has no reflection metadata. Is it decorated with @entity?`);

        // EnumEntity<T> tables mirror Signum: a non-identity int PK (the row id is
        // the enum's underlying value, supplied at seed time) and no version column.
        // The TypeEntity system table shares the seeded treatment for version/ToStr
        // (Signum's [TicksColumn(false)]) but NOT for the PK — see isIdentity below.
        const isEnumEntity = isEnumEntityType(type);
        // Seeded tables (framework-managed, not user CRUD): every @entity("SystemString") — the symbol
        // tables (OperationSymbol, …) + TypeEntity — plus the enum tables (an intrinsic base with no
        // per-type decorator). They get no version / ToStr column.
        const isSeeded = isEnumEntity || typeInfo.entityKind === "SystemString";

        // Whether the table carries a concurrency stamp. A Version column earns its place where a row is
        // edited by PEOPLE, one at a time — so a `@part` row has none by DEFAULT: it is reached and saved
        // through its owner, whose own stamp guards the aggregate, and it is never edited on its own.
        // (That is also why Signum's MList table, which a part row usually stands in for, has none.)
        // A SEEDED table (symbols, enum tables) has none either. `@rowVersionColumn(true|false)` overrides the
        // default in either direction — see the decorator for who uses which.
        //
        // LEGACY MODE gives one BACK to the parts Signum modelled as real ENTITIES — a dashboard part's
        // content, an email service, a scheduler rule, a virtual-MList child — because their tables have
        // one there. Which those are is DERIVED, not declared: a part reached through an owner's ARRAY is
        // Signum's MList table (no stamp, it is not an entity there at all); any other part stands in for
        // a type that has its own table. See mlistRowOwner.
        const isMListRow = mlistRowOwner(type) != null;
        table.isMListRow = isMListRow;
        const partWithoutVersion = typeInfo.entityKind === "Part" && (isMListRow || !this.settings.legacyMode);
        const hasVersion = typeInfo.rowVersionColumn ?? !(isSeeded || partWithoutVersion);
        // Externally-supplied (non-identity) ids: the enum tables (id = the enum value) and any @entity
        // declared `{ identity: false }` (Signum's [PrimaryKey(IdentityBehaviour=false)] — the Symbols,
        // whose ids SymbolLogic assigns/seeds). TypeEntity keeps a real identity PK (generation inserts
        // without ids; TypeLogic.load reads them back), so it does NOT set identity:false.
        const isExternalId = isEnumEntity || typeInfo.identity === false;

        // Primary key + version first, so FK columns can read the PK db type.
        const idInfo = typeInfo.fields['id'] ?? new FieldInfo('id');
        const pkType = idInfo.columnOptions?.primaryKey;
        const pkDbType = pkType != null ? primaryKeyDbType(pkType) : this.settings.primaryKeyDbType;
        // Mirrors PrimaryKeyAttribute: Identity (DB auto-increment) applies to
        // integer keys only — GUID keys are never IDENTITY (it is invalid DDL),
        // and enum tables carry externally-supplied ids (also non-identity).
        // IdentityBehaviour (the DB generates the key) is on by default; for a
        // GUID key that means a DB-side default GENERATOR rather than IDENTITY —
        // see guidKeyDefault. The default key type is int.
        const isGuid = pkType === 'uuid' || pkType === 'uuid7';
        const pkColumn = new PrimaryKeyColumn(this.idiomatic('ID'), pkDbType, /* identity */ !isGuid && !isExternalId);
        if (isGuid)
            pkColumn.default = guidKeyDefault(this.settings.isPostgres, pkType);
        const pk = new FieldPrimaryKey(pkColumn);
        table.primaryKey = pk;
        table.fields['id'] = new EntityField(idInfo, pk, makeGetter('id'));

        if (hasVersion) {
            // LEGACY MODE keeps Signum's `Ticks` column and its DateTime-ticks values, so a Signum application
            // sharing the database still reads a stamp it understands. Leaving legacy mode, `sync` offers the
            // rename to `RowVersion`; declining it drops `Ticks` and starts the new counter from 0.
            const legacy = this.settings.legacyMode;
            const rowVersionInfo = typeInfo.fields['rowVersion'] ?? new FieldInfo('rowVersion');
            const version = new FieldRowVersion(
                new ValueColumn(this.idiomatic(legacy ? 'Ticks' : 'RowVersion'), this.settings.rowVersionDbType, IsNullable.No), legacy);
            table.rowVersion = version;
            table.fields['rowVersion'] = new EntityField(rowVersionInfo, version, makeGetter('rowVersion'));
        }

        const preName = NameSequence.void();
        const rootRoute = FieldRoute.root(table.type);
        for (const [name, fi] of Object.entries(typeInfo.fields)) {
            if (fi.notMapped || RESERVED_FIELDS.has(name))
                continue;
            const route = rootRoute.add(name);
            if (this.settings.isIgnoredFieldRoute(route))
                continue;
            const field = this.generateField(table, fi, preName, route);
            field.avoidExpandOnRetrieving = fi.avoidExpandOnRetrieving === true;
            table.fields[name] = new EntityField(fi, field, makeGetter(name));
        }

        for (const mixinCtor of MixinDeclarations.getMixins(type)) {
            const mixinInfo = getTypeInfo(mixinCtor);
            if (mixinInfo == null)
                continue;
            const mixinFields: { [name: string]: EntityField } = {};
            const mixinRoute = rootRoute.addMixin(mixinCtor);
            for (const [name, mfi] of Object.entries(mixinInfo.fields)) {
                if (mfi.notMapped || RESERVED_FIELDS.has(name))
                    continue;
                const route = mixinRoute.add(name);
                if (this.settings.isIgnoredFieldRoute(route))
                    continue;
                const field = this.generateField(table, mfi, preName, route);
                field.avoidExpandOnRetrieving = mfi.avoidExpandOnRetrieving === true;
                mixinFields[name] = new EntityField(mfi, field, makeGetter(name));
            }
            table.mixins[(mixinCtor as { name: string }).name] = new FieldMixin(mixinFields, mixinCtor as Type<Entity>);
        }

        // EnumEntity's `name` column carries an explicit width (Signum's
        // ToStringColumn); the reflected field alone has no size.
        if (isEnumEntity) {
            const nameField = table.fields['name'];
            if (nameField?.field instanceof FieldValue)
                nameField.field.column.size = ENUM_NAME_SIZE;
        }

        // ToStr column (Signum's `ToStr`): a physical display-string column when the
        // entity has a hand-written `toString()` (own prototype) that is NOT a
        // `@quoted` expression — i.e. one the query provider can't translate to SQL,
        // so it is materialised at save time. A `@quoted` toString is expanded inline
        // in queries instead and needs no column. Enum tables use their `name` column;
        // the TypeEntity system table keeps the inherited default (no ToStr column).
        // LEGACY MODE: an MList table has no ToStr in Signum either — it is not an entity there, so it has
        // nothing to display. (Unlike the version rule above, this is naming-shaped rather than structural:
        // altea's row IS an entity and its display string is real, so it is only dropped when the schema is
        // being made to look like Signum's.)
        if (!isSeeded && !(this.settings.legacyMode && mlistRowOwner(type) != null)) {
            // Resolve toString up the prototype chain (finds an override, or Entity's
            // inherited `@quoted` default). A hand-written, non-`@quoted` toString needs
            // a stored ToStr column; a `@quoted` one (incl. the inherited default) is
            // expanded inline by the query provider, so no column.
            const proto = (type as { prototype?: any }).prototype;
            const toStr = proto?.toString;
            if (typeof toStr === "function" && toStr !== Object.prototype.toString && (toStr as Quoted<Function>).__quoted == null) {
                // Signum's GenerateFieldToString sizes this one through `GetSqlSize(attr, null, …)` too —
                // with no route, so it lands on the per-provider default (200), never on a validator.
                const toStrType = defaultDbType("String", undefined)!;
                table.toStrColumn = new ValueColumn(this.idiomatic("ToStr"), toStrType, IsNullable.Yes,
                    getSqlSize(undefined, toStrType, this.settings.isPostgres));
            }
        }

        table.generateColumns();
        this.applySystemVersioning(table, typeInfo);
        this.generateIndexes(table, typeInfo);
    }

    // @systemVersioned (Signum's [SystemVersioned]): attach the dialect-specific
    // SystemVersionedInfo and add the period columns to the physical layout. SQL Server keeps
    // a start/end datetime2 pair (GENERATED ALWAYS AS ROW START/END HIDDEN); Postgres a single
    // sys_period tstzrange. The history table (default `<Table>History`) is auto-created by SQL
    // Server via SYSTEM_VERSIONING, or by `CREATE TABLE … (LIKE …)` + a versioning trigger on PG.
    private applySystemVersioning(table: Table, typeInfo: TypeInfo): void {
        const cfg = typeInfo.systemVersioned;
        if (cfg == null)
            return;
        // Default history table name: snake `<table>_history` on Postgres, `<Table>History` on
        // SQL Server — each unquoted-clean in its dialect (overridable via the decorator). LEGACY MODE
        // takes Signum's `Name + "_" + Idiomatic("History")` on SQL Server too (`<Table>_History`), or the
        // sync re-points every versioned table at a new, empty history table (see port/LegacyMode.md).
        const defaultHistory = table.name.name + (this.settings.isPostgres ? '_history' : this.settings.legacyMode ? '_History' : 'History');
        const historyName = new ObjectName(cfg.historyTableName ?? defaultHistory, table.name.schema);
        const sv = this.settings.isPostgres
            ? SystemVersionedInfo.postgres(historyName, cfg.sysPeriodColumnName ?? this.idiomatic('SysPeriod'))
            : SystemVersionedInfo.sqlServer(historyName,
                cfg.startColumnName ?? this.idiomatic('SysStartDate'),
                cfg.endColumnName ?? this.idiomatic('SysEndDate'));
        table.systemVersioned = sv;
        for (const col of sv.columns())
            table.columns[col.name] = col;
    }

    // Builds the table's indexes (Signum's Table.GenerateAllIndexes): an automatic non-unique
    // index on every foreign-key column, the field-level @index / @uniqueIndex, and the
    // class-level composite @index / @uniqueIndex(e => …) lambdas. Enum/system tables have no
    // FK columns, so they pick up nothing unless explicitly indexed.
    private generateIndexes(table: Table, typeInfo: TypeInfo): void {
        const addFieldIndexes = (fi: FieldInfo, field: Field): void => {
            const columns = field.columns();
            // An @implementedByAll is indexed PER ID COLUMN — `(TypeID, ID_<pkType>)` — because
            // that pair is what a lookup by (type, id) actually has, and the other pk types'
            // columns are NULL on such a row (Signum's FieldImplementedByAll.GenerateIndexes).
            // These are emitted whatever else the field declares, exactly as Signum concats them.
            if (field instanceof FieldImplementedByAll)
                for (const id of field.idColumns)
                    table.indexes.push(new TableIndex(table, [field.typeColumn, id]));

            // An @implementedBy keeps its per-column FK indexes UNCONDITIONALLY, even when the field
            // also declares @uniqueIndex: Signum's FieldImplementedBy.GenerateIndexes CONCATs the two
            // (`Columns().Select(c => new TableIndex(table, c)).Concat(ImplementationColumns…UniqueIndex)`),
            // where FieldReference.GenerateIndexes instead RETURNS EARLY on a unique index. So
            // `ChangeLogViewLogEntity.user` — one implementation, @uniqueIndex — really does get both
            // `ix_change_log_view_log_user_id_user` and `uix_…`, and a plain reference gets only one.
            if (field instanceof FieldImplementedBy)
                for (const col of columns)
                    if (col.referenceTable != null && !col.avoidForeignKey)
                        table.indexes.push(new TableIndex(table, [col]));

            if (fi.uniqueIndex)
                // Filtered to the rows that actually fill the field, so an OPTIONAL @unique field
                // may be left empty by many rows — Signum's Field.GenerateUniqueIndex.
                table.indexes.push(...generateUniqueIndexes(table, field, columns, fi.avoidAttachToUniqueIndexes));
            else if (fi.index)
                table.indexes.push(new TableIndex(table, columns));
            else if (!(field instanceof FieldImplementedByAll) && !(field instanceof FieldImplementedBy))
                // Default: a non-unique index per foreign-key column (Signum's
                // FieldReference.GenerateIndexes).
                for (const col of columns)
                    if (col.referenceTable != null && !col.avoidForeignKey)
                        table.indexes.push(new TableIndex(table, [col]));
        };

        for (const ef of Object.values(table.fields))
            if (!(ef.field instanceof FieldPrimaryKey))
                addFieldIndexes(ef.fieldInfo, ef.field);
        for (const mixin of Object.values(table.mixins))
            for (const ef of Object.values(mixin.fields))
                addFieldIndexes(ef.fieldInfo, ef.field);

        // Class-level composite indexes: read the covered member paths off each stored @quoted selector's
        // AST (accessedRoutes), then resolve them to columns.
        for (const desc of typeInfo.indexes ?? []) {
            const blocks = table.fieldBlocks(accessedRoutes(table.type, desc.fields));
            const includeColumns = desc.includeFields == null ? undefined : table.columnsOf(accessedRoutes(table.type, desc.includeFields));
            // Render the class-level filtered predicate to SQL now (Quoted → Expression → string).
            const whereSql = desc.where == null ? undefined : getIndexWhere(desc.where, table, this.settings.isPostgres);
            // A UNIQUE index is expanded per polymorphic alternative and filtered to the rows that
            // use it (Signum's AddMultiUniqueIndex); a plain one stays flat, as Signum's AddIndex is.
            if (desc.unique)
                table.indexes.push(...multiUniqueIndexes(table, blocks, this.settings.isPostgres, { includeColumns, where: whereSql }));
            else
                table.indexes.push(new TableIndex(table, blocks.flatMap(b => b.columns), { includeColumns, where: whereSql }));
        }

        // Class-level full-text indexes (Signum's SchemaBuilder.AddFullTextIndex): resolve the
        // selector to its string columns, build the FullTextTableIndex, and — on Postgres — append
        // its generated tsvector column to the table's physical layout so the DDL emits it. Mark the
        // covered fields with hasFullTextIndex (Signum's Schema.HasFullTextIndex → MemberInfo flag).
        for (const desc of typeInfo.fullTextIndexes ?? []) {
            const columns = table.columnsOf(accessedRoutes(table.type, desc.fields));
            const index = new FullTextTableIndex(table, columns, { sqlServer: desc.sqlServer, postgres: desc.postgres });
            table.indexes.push(index);
            for (const col of index.generateColumns(this.settings.isPostgres))
                table.columns[col.name] = col;
            // (FieldInfo.hasFullTextIndex is set by the @fullTextIndex decorator, isomorphically.)
        }

        // Class-level vector indexes (Signum's SchemaBuilder.AddVectorIndex): one vector column per
        // index, resolved from the single-field selector.
        for (const desc of typeInfo.vectorIndexes ?? []) {
            const [column] = table.columnsOf(accessedRoutes(table.type, desc.field));
            table.indexes.push(new VectorTableIndex(table, column, { sqlServer: desc.sqlServer, postgres: desc.postgres }));
        }

        // A SYSTEM-VERSIONED table gets one more index for free: the primary key FOLLOWED BY the period
        // column(s) — `(id, sys_period)` on Postgres, `(id, sys_start_date, sys_end_date)` on SQL Server.
        // That is the shape every AS OF read has (`WHERE id = @id AND <period> @ instant`), and it is the
        // last thing Signum's `Table.GeneratAllIndexes` appends.
        //
        // LEGACY MODE excludes an MList ROW, because Signum's TableMList.GeneratAllIndexes — a separate
        // method from Table's — never adds it: a versioned collection table gets the period COLUMNS but no
        // (id, period) index. altea has one Table class for both, so the distinction has to be asked for;
        // see SchemaSettings.legacyMode and `Table.isMListRow`.
        if (table.systemVersioned != null && !(table.legacyMode && table.isMListRow))
            table.indexes.push(new TableIndex(table, [table.primaryKey.column, ...table.systemVersioned.columns()]));
    }

    // `route` is this field's FieldRoute in the table's row — what SchemaSettings.ignoreFieldRoute is asked
    // with. It tracks the OBJECT model, not the column names `preName` accumulates (a @column({columnName})
    // renames the column, never the route).
    private generateField(table: Table, fi: FieldInfo, preName: NameSequence, route: FieldRoute): Field {
        const isArray = fi.array === true;
        const isLite = fi.lite === true;
        // The field's referenced entity/embedded constructor, resolved by reference via
        // the transformer's `type` thunk (import-safe, rename-proof). undefined for value
        // types and enums, which are classified by name / the isEnum flag below.
        const elementType = this.resolveFieldType(fi);
        // The two deliberate disagreements between the field and its column: @forceNullable → a nullable
        // COLUMN for a non-null field (Signum's IsNullable.Forced), @forceNotNullable → a NOT NULL column
        // for a nullable field (Signum's [ForceNotNullable]).
        const nullable = fi.forceNullable || (fi.legacyForceNullable && this.settings.legacyMode) ? IsNullable.Forced
            : fi.forceNotNullable ? IsNullable.No
                : fi.isNullable === true ? IsNullable.Yes : IsNullable.No;

        // What the owner passes to any referenced Part below, so a Part that restates neither inherits
        // both from the first entity that includes it (owned arrays, polymorphic @implementedBy part
        // references, and single 1-1 part references alike). Read off the TypeInfo rather than from a
        // parameter, so a Part that INHERITED them a moment ago passes on what it effectively has —
        // which is what makes both facets transitive down a chain of parts.
        const ownerTi = getTypeInfo(table.type);
        const inherited: InheritedByPart = {
            entityData: ownerTi?.entityData,
            systemVersioned: ownerTi?.systemVersioned != null,
        };

        // Arrays — only `PartEntity[]` is supported (Altea's MList replacement). The part
        // entity marks its back-pointing FK with a bare @backReference; we locate it here.
        if (isArray) {
            if (!isEntityCtor(elementType))
                throw new Error(`Field '${fi.name}' on ${rawTypeName(table.type)}: collections of non-entity types are not supported (no MList). Model the collection as a part entity (a PartEntity[] field).`);
            this.include(elementType, inherited);
            const childInfo = getTypeInfo(elementType as object);
            const fkEntry = childInfo == null
                ? undefined
                : Object.entries(childInfo.fields).find(([, f]) => f.isBackReference);
            if (fkEntry == null)
                throw new Error(`Part entity ${(elementType as Function).name} (array '${fi.name}' on ${rawTypeName(table.type)}) must mark its owner FK with @backReference.`);
            return new FieldEntityArray(elementType, fkEntry[0], true);
        }

        // Polymorphic references.
        if (fi.implementations != null) {
            // One field, several columns — so a single hand-picked name cannot address them. Signum composes
            // (`Foo_Artist`); altea refuses rather than silently pick a shape (see explicitColumnName).
            if (this.explicitColumnName(fi) != null)
                throw new Error(`Field '${fi.name}' on ${rawTypeName(table.type)}: @column({ columnName }) cannot name a polymorphic reference — it owns one column per implementation. Subclass SchemaBuilder.columnName / .idiomatic to rename them.`);
            if (fi.implementations.kind === 'implementedByAll') {
                // NULLABILITY is Signum's GenerateFieldImplementedByAll exactly: the DISCRIMINATOR
                // carries the field's own (exactly one is written per row), while an id column is
                // nullable as soon as the schema configures SEVERAL pk types, because then only the
                // one matching the target's key is filled.
                const pkTypes = this.settings.implementedByAllPrimaryKeyTypes;
                const idNullable = pkTypes.length > 1 ? IsNullable.Yes : nullable;
                // One id column per configured PK type: `<Field>ID_<Int32|Int64|Guid>`.
                const idColumns = pkTypes.map(t =>
                    new ImplementedByAllIdColumn(this.idiomatic(preName.add(`${this.columnName(fi)}ID_${t.name}`).toString()), t.dbType, t.pkType, idNullable));
                // The type discriminator is the target's TypeEntity int id, so the
                // column references the (auto-included) TypeEntity table.
                const typeTable = this.include(TypeEntity).table;
                const typeColumn = new ImplementedByAllTypeColumn(this.idiomatic(preName.add(`${this.columnName(fi)}ID_Type`).toString()), typeTable, nullable);
                return new FieldImplementedByAll(idColumns, typeColumn, isLite);
            }
            // LEGACY MODE: an MList row's back reference is Signum's `ParentID` — one column, whatever the
            // owner is (GenerateBackReferenceName), because in Signum an MList table has no polymorphic
            // parent at all. So the `_<Impl>` suffix that disambiguates the several columns of an ordinary
            // @implementedBy has nothing to disambiguate here, and there must be exactly one implementation
            // to name: a @part row is one table keyed by one back reference.
            const legacyParent = fi.isBackReference && this.legacyMListColumnBase(table, fi, undefined) != null;
            const implTypes = fi.implementations.types();
            if (legacyParent && implTypes.length !== 1)
                throw new Error(`@backReference '${fi.name}' on ${rawTypeName(table.type)}: a collection row's back reference must resolve to exactly ONE implementation (found ${implTypes.length}) — it is the row's single owner. ${implTypes.length === 0 ? "Widen it from the application with decorateField(…, implementedBy(…))." : ""}`);
            // NULLABILITY, Signum's GenerateFieldImplementedBy exactly: a field with SEVERAL
            // implementations owns several columns of which one is filled, so a non-nullable one is
            // FORCED nullable in the database while staying required in the model; with a SINGLE
            // implementation there is one column and it carries the field's own nullability. That
            // covers a @backReference (which validateEntityArray holds to exactly one implementation,
            // so its ParentID is NOT NULL as Signum's is) and equally the accommodation where a
            // framework type declares `@implementedBy(() => [])` for the app to widen —
            // VisualTipConsumedEntity.user and its six siblings are NOT NULL in Signum too.
            const implNullable = implTypes.length > 1 && nullable === IsNullable.No ? IsNullable.Forced : nullable;
            const columns = implTypes.map(implType => {
                const refTable = this.include(implType, inherited).table;
                const legacyBase = this.legacyMListColumnBase(table, fi, undefined);
                const colName = legacyParent
                    ? this.idiomatic(preName.add(`${legacyBase}ID`).toString())
                    : this.idiomatic(preName.add(`${legacyBase ?? this.columnName(fi)}ID_${cleanTypeName(implType)}`).toString());
                return new ImplementationColumn(colName, refTable, isLite, implNullable);
            });
            return new FieldImplementedBy(columns, isLite);
        }

        // Single reference: Lite<T> or a bare entity type.
        if (isLite || isEntityCtor(elementType)) {
            if (!isEntityCtor(elementType))
                throw new Error(`Field '${fi.name}' on ${rawTypeName(table.type)}: Lite container without an entity element type.`);
            const refTable = this.include(elementType, inherited).table;
            const legacyBase = this.legacyMListColumnBase(table, fi, elementType);
            const baseName = this.explicitColumnName(fi)
                ?? this.idiomatic(this.legacyColumnName(fi) ?? preName.add(`${legacyBase ?? this.columnName(fi)}ID`).toString());
            return new FieldReference(new ReferenceColumn(baseName, refTable, nullable, isLite));
        }

        // Single embedded value object.
        if (isEmbeddedCtor(elementType))
            return this.generateEmbedded(table, fi, preName, route);

        // Enum: FK to the enum's EnumEntity<T> table (Signum's FieldEnum). The
        // enum becomes a real included entity (so it supports mixins / polymorphic
        // references); the column stores its underlying int value, referencing <Enum>(id).
        if (fi.isEnum) {
            const enumObject = fi.getEnum();
            if (enumObject == null)
                throw new Error(`Field '${fi.name}' on ${rawTypeName(table.type)}: enum '${fi.getTypeName() ?? fi.name}' is not registered. Enums declared in the same file as the entity are auto-registered; call registerEnum(...) by hand for cross-file enums.`);
            const refTable = this.include(EnumEntity.typeFor(enumObject)).table;
            const legacyBase = this.legacyMListColumnBase(table, fi, elementType);
            const colName = this.explicitColumnName(fi)
                ?? this.idiomatic(this.legacyColumnName(fi) ?? preName.add(`${legacyBase ?? this.columnName(fi)}ID`).toString());
            return new FieldEnum(new ReferenceColumn(colName, refTable, nullable, /* isLite */ false));
        }

        // JS Date is intentionally unsupported — use Temporal types instead.
        if (fi.typeName === 'Date')
            throw new Error(`Field '${fi.name}' on ${rawTypeName(table.type)}: JS Date is not supported. Use Temporal.PlainDateTime / PlainDate / Instant instead.`);

        // Scalar value.
        const dbType = this.resolveValueDbType(fi);
        if (dbType == null)
            throw new Error(`Field '${fi.name}' on ${rawTypeName(table.type)}: cannot determine a DB type for '${fi.typeName}'. If it is an entity/embedded, ensure its module is imported so it is registered.`);
        // A decimal/numeric column's SCALE, in Signum's own order of preference
        // (SchemaSettings.GetSqlScale): an explicit `@column({ scale })` — its [DbType(Scale=…)] — then
        // `@decimalsValidator(n)`, then the money default numeric(18,2), because a bare `numeric` would
        // store no decimals at all. The validator is the usual one: a property's decimals are a fact
        // about the value, and stating it once also fixes the display format (see defaultFormat).
        const isDecimal = dbType.isDecimal();
        const precision = fi.columnOptions?.precision ?? (isDecimal ? 18 : undefined);
        const scale = fi.columnOptions?.scale ?? (isDecimal ? fi.decimalPlaces ?? 2 : undefined);
        const legacyValueBase = this.legacyMListColumnBase(table, fi, undefined);
        const name = this.explicitColumnName(fi)
            ?? this.idiomatic(this.legacyColumnName(fi) ?? preName.add(legacyValueBase ?? this.columnName(fi)).toString());
        const column = new ValueColumn(name, dbType, nullable, getSqlSize(fi, dbType, this.settings.isPostgres), precision, scale);
        return new FieldValue(column);
    }

    private generateEmbedded(table: Table, fi: FieldInfo, preName: NameSequence, route: FieldRoute): FieldEmbedded {
        const embeddedType = this.resolveFieldType(fi);
        const typeInfo = embeddedType != null ? getTypeInfo(embeddedType) : undefined;
        if (typeInfo == null)
            throw new Error(`Embedded type '${fi.getTypeName() ?? fi.name}' (field '${fi.name}') has no reflection metadata.`);

        // An explicit name REPLACES the sequence its members hang off, as in Signum (`NameSequence.GetVoid`).
        const explicit = this.explicitColumnName(fi);
        // LEGACY MODE: an MList of embeddeds inlines the element's members with NO prefix at all
        // (legacyMListColumnBase answers "" there) — Signum has no property name to prefix them with.
        const legacyBase = this.legacyMListColumnBase(table, fi, embeddedType);
        const embeddedPre = explicit != null ? NameSequence.void().add(explicit)
            : legacyBase === "" ? NameSequence.void()
                : preName.add(legacyBase ?? this.columnName(fi));
        const hasValue = fi.isNullable === true
            ? new EmbeddedHasValueColumn(this.idiomatic(embeddedPre.add('HasValue').toString()))
            : undefined;

        const embeddedFields: { [name: string]: EntityField } = {};

        const addField = (name: string, efi: FieldInfo, owner: FieldRoute): void => {
            if (efi.notMapped || RESERVED_FIELDS.has(name))
                return;
            const fieldRoute = owner.add(name);
            if (this.settings.isIgnoredFieldRoute(fieldRoute))
                return;
            const field = this.generateField(table, efi, embeddedPre, fieldRoute);
            field.avoidExpandOnRetrieving = efi.avoidExpandOnRetrieving === true;
            // A nullable embedded can be entirely absent, so every flattened
            // sub-column must be nullable regardless of the sub-field's own
            // nullability — presence is tracked by the hasValue column.
            //
            // EXCEPT another hasValue column, from an embedded nested inside this one: that column IS
            // a presence flag, and `false` already says "absent". Making it nullable invents a third
            // state that means nothing, and no Signum database has one — all 37 HasValue columns in a
            // Southwind database are NOT NULL. The saver writes `false` rather than NULL for a nested
            // embedded whose parent is absent (pushFieldValues recurses with a null value), so the
            // stricter column is what it was always filling.
            if (hasValue != null)
                for (const col of field.columns())
                    if (!(col instanceof EmbeddedHasValueColumn))
                        (col as { nullable: IsNullable }).nullable = IsNullable.Yes;
            embeddedFields[name] = new EntityField(efi, field, makeGetter(name));
        };

        for (const [name, efi] of Object.entries(typeInfo.fields))
            addField(name, efi, route);

        // An embedded's MIXIN fields (Signum's FieldEmbedded.Mixins — e.g. Signum.Files' BigStringMixin, which
        // hangs a FilePathEmbedded off every BigStringEmbedded so the text can live in a file instead of the
        // row). altea divergence: they are FLATTENED into `embeddedFields` rather than grouped in a per-mixin
        // dictionary, because altea inlines mixin fields onto the instance (`embedded.mixin(X)` returns
        // `this`) — so the flat map IS the truth, and every downstream consumer (retriever, saver, the
        // serializer's own mixin-aware field plan, FilePathEmbeddedLogic's schema scan) works unchanged.
        // Consequence: `embedded.mixin(X)` is not navigable in a LINQ query (only an ENTITY carries a
        // FieldMixin the binder can match); read such a field in memory instead.
        for (const mixinCtor of MixinDeclarations.getMixins(embeddedType as Type<EmbeddedEntity>)) {
            const mixinInfo = getTypeInfo(mixinCtor);
            if (mixinInfo == null)
                continue;
            const mixinRoute = route.addMixin(mixinCtor);
            for (const [name, mfi] of Object.entries(mixinInfo.fields)) {
                if (embeddedFields[name] != null)
                    throw new Error(`Mixin '${(mixinCtor as { name: string }).name}' field '${name}' collides with a field of embedded '${fi.getTypeName() ?? fi.name}'.`);
                addField(name, mfi, mixinRoute);
            }
        }

        return new FieldEmbedded(hasValue, embeddedFields);
    }

    // Every owned collection under `fields`, including those declared inside an EMBEDDED — which is
    // flattened onto this same table, so its collection rows point back at THIS entity and are checked
    // against it. That check is what enforces the rule for the nested case: a child whose
    // @backReference names the embedded (or any other type) fails here, at schema build, naming the route.
    private validateEntityArrays(table: Table, fields: { [name: string]: EntityField }, prefix = ""): void {
        for (const [name, ef] of Object.entries(fields)) {
            if (ef.field instanceof FieldEntityArray)
                this.validateEntityArray(table, ef.field, ef.fieldInfo, prefix + name);
            else if (ef.field instanceof FieldEmbedded)
                this.validateEntityArrays(table, ef.field.embeddedFields, prefix + name + ".");
        }
    }

    private validateEntityArray(parentTable: Table, field: FieldEntityArray, fi: FieldInfo, route = fi.name): void {
        const childTable = this.schema.tables.get(field.childType);
        if (childTable == null)
            throw new Error(`Entity array '${route}' on ${rawTypeName(parentTable.type)}: child type ${rawTypeName(field.childType)} is not included in the schema.`);

        const childFk = childTable.fields[field.childFkProperty];
        if (childFk == null)
            throw new Error(`@backReference '${route}' on ${rawTypeName(parentTable.type)}: child ${rawTypeName(field.childType)} has no property '${field.childFkProperty}'.`);

        // The back reference is normally a plain reference; it may also be an @implementedBy the
        // application widened (see backReferenceOwner), in which case there must be exactly ONE
        // implementation and it must be this owner — a @part row is one table keyed by one back reference.
        const cf = childFk.field;
        const points = cf instanceof FieldReference ? cf.column.referenceTable === parentTable
            : cf instanceof FieldImplementedBy ? cf.implementationColumns.length === 1
                && cf.implementationColumns[0].referenceTable === parentTable
            : false;
        if (!points) {
            const found = cf instanceof FieldImplementedBy
                ? ` It resolves to ${cf.implementationColumns.length === 0 ? "no implementation — widen it from the application with decorateField(…, implementedBy(…))" : cf.implementationColumns.map(c => rawTypeName(c.referenceTable!.type)).join(" / ")}.`
                : "";
            throw new Error(`@backReference '${route}' on ${rawTypeName(parentTable.type)}: child property '${field.childFkProperty}' must be a reference back to ${rawTypeName(parentTable.type)}` + (route.includes(".") ? " — a collection inside an embedded belongs to the entity that holds the embedded, so the @backReference must name that entity." : ".") + found);
        }
    }

    // Resolves a field's referenced entity/embedded constructor via the transformer-emitted
    // `type` thunk (captured by reference — import-safe, rename-proof, no registration
    // order), falling back to the name registry for hand-written metadata. undefined for
    // value/enum fields and @implementedBy interface references (handled by their branches).
    private resolveFieldType(fi: FieldInfo): unknown {
        return fi.getFunction();
    }

    private resolveValueDbType(fi: FieldInfo): AbstractDbType | undefined {
        const co = fi.columnOptions;
        if (co?.sqlDbType != null || co?.pgDbType != null)
            return new AbstractDbType(co.sqlDbType ?? co.pgDbType!, co.pgDbType ?? co.sqlDbType!);
        return defaultDbType(fi.typeName, fi.subTypeName);
    }

    /**
     * The CONVENTIONAL logical (PascalCase) base name a field contributes to its column(s) — the capitalised
     * field name. OVERRIDE POINT, the entity-side counterpart of `ViewBuilder.columnName`; the owning type is
     * reachable as `fi.declaringType`.
     *
     * EVERY field a FieldInfo describes passes through here — a value, an embedded (whose members are then
     * prefixed with it), a reference's `<Field>ID`, an enum's, and each `@implementedBy` /
     * `@implementedByAll` implementation column. Only the fixed columns have no FieldInfo to route
     * (`ID` / `Version` (`Ticks`) / `ToStr` / the @systemVersioned period ones); {@link idiomatic} is the hook that
     * covers those.
     *
     * Signum's counterpart is `GenerateFieldName(PropertyRoute, KindOfField)`, which BUNDLES three things:
     * this name, the `ID` suffix keyed by `KindOfField`, and `Idiomatic`. altea splits them — the suffix is
     * applied at each reference call site, the dialect rule is {@link idiomatic}, and an explicit rename is
     * {@link explicitColumnName} — so an override here changes the conventional base name for every kind,
     * and cannot change the `ID` convention itself.
     */
    protected columnName(fi: FieldInfo): string {
        return cap(fi.name);
    }

    /**
     * LEGACY MODE: the column-name half of "an MList table is not an entity". Signum names an MList
     * table's two columns without reference to any property, because an MList element HAS no property:
     *
     *   - the back reference is always `ParentID` (`GenerateBackReferenceName`), whatever the owner is;
 *   - a [PreserveOrder] row index is always `Order` (`orderAttr.Name ?? Idiomatic("Order")`, built with
 *     a null route), whatever the field holding it is called — which matters because the obvious name
 *     is often taken: OrderLineEntity's back reference IS `order`, so its index has to be `rowOrder`,
 *     and in legacy mode the two swap into Signum's `ParentID` + `Order`;
     *   - the element column is named from the element TYPE (`GenerateMListFieldName`) — `EntityID` for a
     *     `Lite<Entity>`, `TypeConditionID` for a `Lite<TypeConditionSymbol>`, the enum's own name for an
     *     enum, and NOTHING for an embedded (its members are inlined with no prefix at all).
     *
     * altea names both after the FIELD it invented for the row (`lane`/`actor`, `emailTemplate`/`culture`),
     * which is better to read and matches nothing. Returns the base name the caller appends `ID` to, `""`
     * for an embedded (no prefix), or undefined when the rule does not apply.
     */
    private legacyMListColumnBase(table: Table, fi: FieldInfo, elementType: unknown): string | undefined {
        // `table.type` widens to a VIEW type too; a view is never an MList row (it is not generated at all).
        if (!this.settings.legacyMode || !isEntityCtor(table.type) || mlistRowOwner(table.type) == null)
            return undefined;

        if (fi.isBackReference)
            return "Parent";

        if (fi.isRowOrder)
            return "Order";

        if (!fi.isValueField)
            return undefined;

        // A POLYMORPHIC element: Signum reads the DECLARED type (`Lite.Extract(route.Type)`), which for an
        // `@implementedBy` field is the base the lite is declared as — `Lite<Entity>` → "Entity", giving
        // `EntityID_User` / `EntityID_Role`. The implementations only supply the per-column suffix.
        if (fi.implementations != null)
            return cleanNameOfDeclaredType(fi) ?? "Entity";

        if (isEmbeddedCtor(elementType))
            return ""; // Signum inlines an embedded element's members with no prefix

        const enumObject = fi.isEnum ? fi.getEnum() : undefined;
        if (enumObject != null)
            return enumNameOf(enumObject) ?? cap(fi.name);

        return isEntityCtor(elementType) ? cleanTypeName(elementType) : cap(fi.name);
    }

    /**
     * `@column({columnName})` — Signum's `[ColumnName]`, read where Signum reads it (in the name block of
     * `GenerateField`, i.e. before any convention applies) so it means the same thing for every kind of
     * field: **this IS the column name**. Verbatim — no embedded prefix, no `ID` suffix, and no dialect
     * mapping, since a hand-picked name is not altea's to re-spell.
     *
     * DIVERGENCE, in the corner Signum composes and altea refuses: for `@implementedBy` /
     * `@implementedByAll` one field owns SEVERAL columns, so a single name cannot address them (Signum
     * appends the implementation to it — `Foo_Artist`). altea throws instead of silently picking a shape;
     * naming those is what subclassing {@link columnName} / {@link idiomatic} is for.
     */
    private explicitColumnName(fi: FieldInfo): string | undefined {
        return fi.columnOptions?.columnName;
    }

    /**
     * LEGACY MODE: the LOGICAL name Signum gives this field's column (`@legacyColumnName`), replacing the
     * one {@link columnName} would compose — including its `ID` suffix, since what Signum calls the column
     * is the whole name and not a stem.
     *
     * Unlike `@column({ columnName })` it still goes through {@link idiomatic}: it names what SIGNUM calls
     * the column, and mapping a Signum name to the dialect is exactly what `idiomatic` is (`ResourceTypeID`
     * → `resource_type_id` on Postgres, unchanged on SQL Server) — so one declaration is right on both,
     * where a verbatim name could only ever be right on one. A hand-picked `@column({ columnName })` is
     * still verbatim and still wins, because that one is not altea's to re-spell.
     *
     * Only for a field owning exactly ONE column — a value, a reference or an enum. An embedded's name is a
     * PREFIX rather than a column, and a polymorphic reference owns one column per implementation (which is
     * why naming those is refused outright).
     */
    private legacyColumnName(fi: FieldInfo): string | undefined {
        return this.settings.legacyMode ? fi.legacyColumnName : undefined;
    }

    /**
     * Final PHYSICAL column name for a logical (PascalCase) one — Signum's `Idiomatic(name)` verbatim
     * (`IsPostgres ? name.PascalToSnake() : name`), so both dialects match Signum (`SexID` / `sex_id`,
     * `AuthorID_Artist` / `author_id_artist`).
     *
     * OVERRIDE POINT for a whole-schema naming convention, and the only one that sees EVERY column: the
     * value/embedded names {@link columnName} produced, the `<Field>ID…` of every reference kind, and the
     * fixed `ID` / `Version` (`Ticks`) / `ToStr` / @systemVersioned period columns, which no FieldInfo covers. (Signum's
     * `Idiomatic` is public but NOT virtual — making this overridable is an altea addition.)
     */
    protected idiomatic(logical: string): string {
        return this.settings.isPostgres ? pascalToSnake(logical) : logical;
    }
}
