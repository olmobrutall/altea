import { XMLBuilder, XMLParser } from "fast-xml-parser";
import { table } from "@altea/altea/server/table";
import { toStrings } from "@altea/altea/server/Database";
import type { BaseEntity, Entity, Type } from "@altea/altea/data/entity";
import { MixinDeclarations } from "@altea/altea/data/mixinDeclarations";
import { Lite, LiteImp } from "@altea/altea/data/lite";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { RoleEntity } from "@altea/altea-auth/data/Role";
import { Symbol } from "@altea/altea/data/symbol";
import type { SchemaBuilder } from "@altea/altea/server/schema/schemaBuilder";
import type { ResetLazy } from "@altea/altea/server/resetLazy";
import { PropertyRouteTranslationLogic, type InstanceTranslationLookup } from "@altea/altea/server/propertyRouteTranslation";
import { TranslationQueue } from "./TranslationXml";
import { isGraphModified } from "@altea/altea/data/changes";
import { QueryEntity } from "@altea/altea/data/queryEntity";
import { TypeEntity } from "@altea/altea/data/typeEntity";
import { TypeLogic, type TypeCaches } from "@altea/altea/server/typeLogic";
import { SymbolLogic, type SymbolCaches } from "@altea/altea/server/symbolLogic";
import { cleanTypeName, isLegacyMode, resolveCleanType } from "@altea/altea/data/registration";
import {
    UserAssetPreviewModel, UserAssetPreviewLineEmbedded, LiteConflictEmbedded, EntityAction, type IUserAssetEntity,
} from "../data/UserAssets";

// Port of Signum.UserAssets' UserAssetsExporterImporter.cs — see port/UserAssets.md.
//
// The XML import/export engine. Each asset type registers its (de)serializer HERE via
// `UserAssetsImporter.register`, because altea entities are isomorphic and cannot carry XML code. XML is
// produced / parsed with fast-xml-parser, attributes prefixed "@_" for the builder and read back as bare
// keys by the parser.
//
// The preview is New / Different / Identical, decided like Signum's PreviewContext by applying the XML to
// the loaded asset and asking isGraphModified, plus the lite conflicts (TODO: custom resolution).
// Referenced queries and types are resolved by KEY at import rather than included; dependent USER ASSETS
// (a chart's CustomDrilldowns) ARE included recursively through ctx.include.

const ATTR = "@_";

/**
 * Match a collection's rows to the XML BY ID, never by position.
 *
 * A collection whose rows are `@primaryKey("uuid")` writes that id per row on export (the `Guid`
 * attribute, {@link rowGuid}) and matches on it here, which is what makes a row's identity survive an
 * export/import across databases: a matched row is REUSED, so it keeps its id and its clean snapshot and
 * an unchanged row is not rewritten; a row the database does not have yet is created carrying the id from
 * the file, so importing the same file elsewhere yields the same ids. Matching by POSITION instead is
 * silently destructive three ways — see port/UserAssets.md.
 *
 * XML with NO `Guid` on any element — written before the ids were, or by a consumer that does not declare
 * them — falls back to positional matching, so importing an old file is not reported as a change. A file
 * where only SOME rows carry one is an error rather than a half-applied guess.
 *
 * `sync` also receives the element's INDEX, because a row can be matched, reused or created and some state
 * depends on the position rather than on the XML (UserChart binds each column's ScriptColumn that way).
 */
export function syncRows<T extends Entity>(
    current: T[],
    elements: Record<string, unknown>[] | undefined,
    create: () => T,
    sync: (row: T, xml: Record<string, unknown>, index: number) => void,
): T[] {
    const xs = elements ?? [];

    const withGuid = xs.filter(x => x["Guid"] != null);

    if (withGuid.length === 0)
        return xs.map((x, i) => {
            const row = current[i] ?? create();
            sync(row, x, i);
            return row;
        });

    if (withGuid.length !== xs.length)
        throw new Error(`${xs.length - withGuid.length} of the ${xs.length} elements have no Guid attribute. `
            + "Either all of them do (the row id) or none of them (an older file, matched by position).");

    const byId = new Map(current.filter(r => r.id != null).map(r => [String(r.id), r]));

    return xs.map((x, i) => {
        const guid = String(x["Guid"]);
        const existing = byId.get(guid);
        if (existing != undefined) {
            sync(existing, x, i);
            return existing; // keeps its id and snapshot, so an unchanged row is not updated
        }
        const row = create();
        row.id = guid;
        sync(row, x, i);
        return row;
    });
}

/**
 * Match a collection's rows to the XML by POSITION, reusing the existing ones, for rows that carry no id of
 * their own in the XML. Rebuilding them instead would report every import as a change: a new row is modified.
 */
export function positionalRows<T extends Entity>(
    current: T[] | null | undefined,
    elements: Record<string, unknown>[],
    create: () => T,
    fill: (row: T, xml: Record<string, unknown>, index: number) => void,
): T[] {
    return elements.map((x, i) => {
        const row = current?.[i] ?? create();
        fill(row, x, i);
        return row;
    });
}

/**
 * How one asset references another in the XML: its LONG lite key, `UserQuery;<guid>;Next Orders`. The type
 * and the name make a reference readable in a file and in a diff, at the price of redundancy; the Guid alone
 * is the identity, so `Type;<guid>` and a bare Guid — what older files hold — are read too (see
 * {@link referencedGuid}). A renamed asset leaves the name stale in the files that reference it until they
 * are written again, which changes nothing they mean.
 *
 * LEGACY MODE writes the bare Guid, which is what Signum's `IToXmlContext.Include` returns and the only
 * form its importer parses: a file exported here still imports into the Signum application.
 */
export function assetReference(asset: IUserAssetEntity | Lite<Entity>): string {
    if (isLegacyMode())
        return String(asset.id);
    return asset instanceof Lite ? asset.keyLong() : `${cleanTypeName(asset.getType())};${String(asset.id)};${asset.toString()}`;
}

const referenceRegex = /^(?:[A-Za-z_][A-Za-z0-9_]*;)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:;[\s\S]*)?$/i;

/** The Guid of an asset reference (`Type;<guid>;toStr`, `Type;<guid>` or a bare `<guid>`); `undefined` when it is not one. */
export function referencedGuid(text: string): string | undefined {
    return referenceRegex.exec(text)?.[1];
}

/** The `Guid` attribute a row of a `@primaryKey("uuid")` collection writes — see {@link syncRows}. */
export function rowGuid(row: Entity): Record<string, unknown> {
    return row.id == null ? {} : { [ATTR + "Guid"]: String(row.id) };
}

// ---- The (de)serialization context APIs ---------------------------------------------------------------

/**
 * Where an asset's binaries (a template document, an image attachment) go. A serializer never writes
 * base64 itself: `write` returns what to spread onto the element, and `read` takes that element back.
 * The one-file export inlines base64 (`#text`); a sync folder writes a sidecar file and a `Path`.
 */
export interface BinaryStore {
    write(fileName: string, bytes: Uint8Array): Record<string, unknown>;
    read(element: Record<string, unknown>): Uint8Array;
}

export const inlineBinaryStore: BinaryStore = {
    write: (_fileName, bytes) => ({ "#text": Buffer.from(bytes).toString("base64") }),
    read: element => {
        if (element[ATTR + "Path"] != null)
            throw new Error(`The binary '${String(element[ATTR + "Path"])}' is a sidecar file of a sync folder; `
                + "import it through the asset sync, not as a single XML file.");
        return new Uint8Array(Buffer.from(textOf(element["#text"]), "base64"));
    },
};

function textOf(value: unknown): string {
    const v = Array.isArray(value) ? value[0] : value;
    return v == null ? "" : String(v);
}

export interface IToXmlContext {
    /** Add an asset to the export set (recursively) and return the reference to write — see {@link assetReference}. */
    include(entity: IUserAssetEntity): string;
    /** Retrieve the full entity behind a lite (for reading fields into the XML). */
    retrieveLite<T extends Entity>(lite: Lite<T>): Promise<T>;
    readonly binary: BinaryStore;
    /** The asset being written: the owner of the translations of its rows (see TranslationXml). */
    readonly asset?: Entity;
    /** The current translations, for writeAttributeWithTranslations / writeElementWithTranslations. */
    readonly translations: InstanceTranslationLookup;
}

export interface IFromXmlContext {
    readonly isPreview: boolean;
    readonly binary: BinaryStore;
    /** The asset being read: the owner of the translations of its rows (see TranslationXml). */
    readonly asset?: Entity;
    /** What readAttributeWithTranslations / readElementWithTranslations read, saved after the assets. */
    readonly translations: TranslationQueue;
    /** The type↔id snapshot for this import, resolved once up front so a `fromXml` can resolve a stored
     *  type id back to its row without awaiting — e.g. inside a `syncRows` / `positionalRows` fill. */
    readonly typeCaches: TypeCaches;
    /** Every symbol type's cache, likewise resolved once: an XML reference can name a permission, a tour
     *  trigger or any other symbol by key. */
    readonly symbols: SymbolCaches;
    getQuery(queryKey: string): QueryEntity;
    /** Like `getQuery`, but `undefined` for a key that is not a registered query (e.g. a polymorphic
     *  reference that may instead be a permission). */
    tryGetQuery(queryKey: string): QueryEntity | undefined;
    getType(cleanName: string): Lite<TypeEntity>;
    tryGetType(cleanName: string): Lite<TypeEntity> | undefined;
    /** The already-materialized asset a reference names — see {@link assetReference}. */
    getEntity(reference: string): IUserAssetEntity;
    /** Signum's ParseLite: the lite a stored key stands for in THIS database. `route` (the member it is read
     *  into, `(UserQuery).owner`) keys its lite conflict; undefined when the conflict resolved to nothing. */
    parseLite(liteKey: string, route?: string): Lite<Entity> | undefined;
    /**
     * Signum's depth-first GetEntity, for an importer that SAVES while it fills (the Workflow): the assets of this
     * file with these guids are filled and saved now, before it points at them. Nothing in a preview. Optional, so a
     * hand-made context (a test's) need not provide it.
     */
    ensureSaved?(guids: readonly string[]): Promise<void>;
}

// ---- Per-type registration ----------------------------------------------------------------------------

export interface UserAssetTypeConfig<T extends IUserAssetEntity = IUserAssetEntity> {
    /** The XML element name = the asset's clean type name ("UserQuery"). */
    elementName: string;
    /** A fresh, empty instance to fill on import. */
    create(): T;
    /** Serialize the entity to an XML-object (attrs prefixed "@_", nested elements as objects/arrays). */
    toXml(entity: T, ctx: IToXmlContext): Record<string, unknown> | Promise<Record<string, unknown>>;
    /** Fill the entity from a parsed XML-object. MAY be async: resolving a reference (a model registry
     *  row, a symbol) can need the database, and the import loop awaits — doing it fire-and-forget would
     *  race the save that follows. */
    fromXml(entity: T, xml: Record<string, unknown>, ctx: IFromXmlContext): void | Promise<void>;
    /** Find the existing DB row for a guid. */
    load(guid: string): Promise<T | undefined>;
    /** Persist the asset through its registered Save operation. */
    save(entity: T): Promise<void>;
}

/** Signum's `IUserAssetMixin`: a mixin that writes itself onto its owner's element (an attribute, a child). */
export interface UserAssetMixinConfig<M extends BaseEntity = BaseEntity> {
    toXml(mixin: M, element: Record<string, unknown>, ctx: IToXmlContext): void;
    fromXml(mixin: M, element: Record<string, unknown>, ctx: IFromXmlContext): void;
}

const registry = new Map<string, UserAssetTypeConfig>();
const mixinRegistry = new Map<Type<BaseEntity>, UserAssetMixinConfig>();

export namespace UserAssetsImporter {
    export function register<T extends IUserAssetEntity>(config: UserAssetTypeConfig<T>): void {
        registry.set(config.elementName, config);
    }

    export function registerMixin<M extends BaseEntity>(mixin: Type<M>, config: UserAssetMixinConfig<M>): void {
        mixinRegistry.set(mixin, config as UserAssetMixinConfig);
    }

    /** Every registered mixin of `entity` expands `element` — for an asset, and for the elements of the
     *  objects an asset serializes itself (a workflow's pools, lanes, activities…). */
    export function toXmlMixins(entity: Entity, element: Record<string, unknown>, ctx: IToXmlContext): void {
        for (const m of MixinDeclarations.getMixins(entity.getType()))
            mixinRegistry.get(m)?.toXml(entity.mixin(m), element, ctx);
    }

    export function fromXmlMixins(entity: Entity, element: Record<string, unknown>, ctx: IFromXmlContext): void {
        for (const m of MixinDeclarations.getMixins(entity.getType()))
            mixinRegistry.get(m)?.fromXml(entity.mixin(m), element, ctx);
    }

    export function configFor(elementName: string): UserAssetTypeConfig {
        const c = registry.get(elementName);
        if (c == null)
            throw new Error(`UserAssets: no registered asset type for XML element '${elementName}'`);
        return c;
    }

    export function configs(): UserAssetTypeConfig[] {
        return [...registry.values()];
    }

    export function configForEntity(entity: IUserAssetEntity): UserAssetTypeConfig {
        // The registered elementName equals the entity's clean type name; entities carry their ctor name.
        const name = entity.constructor.name.replace(/Entity$/, "");
        const direct = registry.get(name) ?? registry.get(entity.constructor.name);
        if (direct != null)
            return direct;
        // Fallback: scan for a config whose create() yields the same ctor.
        for (const c of registry.values())
            if (c.create().constructor === entity.constructor)
                return c;
        throw new Error(`UserAssets: entity '${entity.constructor.name}' is not registered as a user asset`);
    }

    // ---- Export --------------------------------------------------------------------------------------

    export async function toXml(entities: IUserAssetEntity[]): Promise<string> {
        const elements = new Map<string, { name: string; obj: Record<string, unknown> }>();
        // Per asset, the assets it included, in the order it did.
        const included = new Map<string, string[]>();
        const pending: IUserAssetEntity[] = [];

        const ctx: IToXmlContext = {
            include(entity) {
                const guid = String(entity.id); // the uuid PK is the asset's portable identity
                if (!elements.has(guid)) {
                    elements.set(guid, { name: "", obj: {} }); // placeholder to break cycles
                    pending.push(entity);
                }
                return assetReference(entity);
            },
            retrieveLite: lite => lite.retrieve(),
            binary: inlineBinaryStore,
            translations: await PropertyRouteTranslationLogic.loadInstanceTranslations(),
        };

        for (const e of entities)
            ctx.include(e);

        // Drain the include queue (dependent assets may enqueue more).
        while (pending.length > 0) {
            const e = pending.shift()!;
            const cfg = configForEntity(e);
            const guid = String(e.id);
            const references: string[] = [];
            included.set(guid, references);
            const own: IToXmlContext = {
                ...ctx, asset: e,
                include(entity) {
                    references.push(String(entity.id));
                    return ctx.include(entity);
                },
            };
            // The Guid is the element's FIRST attribute, as Signum writes it: it is what a reader looks for.
            const obj = { [ATTR + "Guid"]: guid, ...await cfg.toXml(e, own), [ATTR + "Guid"]: guid };
            toXmlMixins(e, obj, own);
            elements.set(guid, { name: cfg.elementName, obj });
        }

        // Signum's order: its `Include` serializes a referenced asset on the spot, so an asset is written after
        // the ones it references, in the order it references them.
        const ordered: { name: string; obj: Record<string, unknown> }[] = [];
        const visited = new Set<string>();
        const visit = (guid: string): void => {
            if (visited.has(guid))
                return;
            visited.add(guid);
            for (const referenced of included.get(guid) ?? [])
                visit(referenced);
            ordered.push(elements.get(guid)!);
        };
        for (const e of entities)
            visit(String(e.id));

        return build(ordered);
    }

    /**
     * ONE asset, alone in its file and its ROOT element (no `<Entities>`). A referenced asset is written as
     * its Guid and handed to `reference` instead of being included, because in a sync folder it lives in a
     * file of its own.
     */
    export async function toAssetXml(entity: IUserAssetEntity, binary: BinaryStore,
        reference: (referenced: IUserAssetEntity) => void, translations?: InstanceTranslationLookup): Promise<string> {
        const cfg = configForEntity(entity);
        const ctx: IToXmlContext = {
            include(referenced) {
                if (referenced !== entity)
                    reference(referenced);
                return assetReference(referenced);
            },
            retrieveLite: lite => lite.retrieve(),
            binary,
            translations: translations ?? await PropertyRouteTranslationLogic.loadInstanceTranslations(),
        };
        const guid = String(entity.id);
        const obj = { [ATTR + "Guid"]: guid, ...await cfg.toXml(entity, { ...ctx, asset: entity }), [ATTR + "Guid"]: guid };
        toXmlMixins(entity, obj, ctx);
        return xmlBuilder().build({ [cfg.elementName]: obj });
    }

    // Each element is built on its own and in the given order: the builder's object form groups children by
    // name, which would move an asset away from the place Signum writes it at.
    function build(elements: { name: string; obj: Record<string, unknown> }[]): string {
        const builder = xmlBuilder();
        const inner = elements.map(({ name, obj }) => {
            const xml = builder.build({ Entities: { [name]: obj } }).trimEnd();
            return xml.slice(xml.indexOf("\n") + 1, xml.lastIndexOf("\n") + 1);
        });
        return `<Entities>\n${inner.join("")}</Entities>\n`;
    }

    function xmlBuilder(): XMLBuilder {
        // `cdataPropName`: a serializer writes `{ "#cdata": code }` for a script (Signum's `XCData`); without it
        // the builder emits an invalid `<#cdata>` ELEMENT. The parser needs no counterpart — by default it
        // folds a CDATA section into the element's text, which is what every reader takes with `str()`.
        return new XMLBuilder({
            attributeNamePrefix: ATTR, ignoreAttributes: false, format: true, suppressEmptyNode: true,
            cdataPropName: "#cdata",
            // Off: by default a `true` attribute is written bare (`<A RequiresOpen>`), which is not XML and
            // read back as absent.
            suppressBooleanAttributes: false,
        });
    }

    // ---- Preview -------------------------------------------------------------------------------------

    /**
     * Signum's PreviewContext: every asset is loaded (or created), the XML is applied to it IN MEMORY, and
     * the action is derived from the result — New when there was no row, Different when anything in its
     * graph is now modified against the snapshot taken at load, Identical otherwise. Nothing is saved.
     * Only Different lines default to override; an Identical one is left alone by the import.
     */
    export async function preview(content: string): Promise<UserAssetPreviewModel> {
        const parsedByGuid = parseByGuid(content);
        const model = UserAssetPreviewModel.create({ lines: [] });

        const materialized = new Map<string, IUserAssetEntity>();
        const isNew = new Set<string>();
        for (const [guid, p] of parsedByGuid) {
            const cfg = registry.get(p.elementName);
            if (cfg == null)
                continue;
            const existing = await cfg.load(guid);
            const entity = existing ?? cfg.create();
            if (existing == null) {
                entity.id = guid;
                isNew.add(guid);
            }
            materialized.set(guid, entity);
        }

        // Signum's PreviewContext.ParseLite asks the database for each lite as it is read; a fromXml is
        // synchronous here, so the lites are recorded on a first pass, looked up together, and an asset with a
        // conflict is filled again with the conflicts' answers — which is what Signum's entity ends up holding.
        let filling: string | undefined;
        const read: ReadLite[] = [];
        const ctx = await fromXmlContext(true, materialized, {
            parseLite: (key, route, parse) => {
                const parsed = parse(key);
                if (filling != null)
                    read.push({ guid: filling, route: route ?? "", key, parsed });
                return parsed;
            },
        });
        // One queue per asset, replaced when the asset is filled again: what it read decides Different.
        const translations = new Map<string, TranslationQueue>();
        const fill = async (guid: string, ctx: IFromXmlContext): Promise<void> => {
            const entity = materialized.get(guid);
            if (entity == null)
                return;
            const p = parsedByGuid.get(guid)!;
            const queue = new TranslationQueue();
            translations.set(guid, queue);
            const own = { ...ctx, translations: queue, asset: entity };
            filling = guid;
            await registry.get(p.elementName)!.fromXml(entity, p.obj, own);
            fromXmlMixins(entity, p.obj, own);
            filling = undefined;
        };
        for (const guid of parsedByGuid.keys())
            await fill(guid, ctx);

        const conflicts = await findLiteConflicts(read);
        if (conflicts.size > 0) {
            const resolving = await fromXmlContext(true, materialized, {
                parseLite: (key, route, parse) => resolveConflict(conflicts, filling, key, route, parse),
            });
            for (const guid of conflicts.keys())
                await fill(guid, resolving);
        }

        for (const [guid, p] of parsedByGuid) {
            const entity = materialized.get(guid);
            const action = entity == null || isNew.has(guid) ? EntityAction.New :
                isGraphModified(entity) || await translations.get(guid)!.differs() ? EntityAction.Different :
                EntityAction.Identical;

            model.lines.push(UserAssetPreviewLineEmbedded.create({
                type: p.elementName,
                guid: guid as UserAssetPreviewLineEmbedded["guid"],
                text: String(p.obj[ATTR + "DisplayName"] ?? p.obj[ATTR + "Name"] ?? guid),
                action,
                overrideEntity: action === EntityAction.Different,
                liteConflicts: [...conflicts.get(guid)?.values() ?? []],
            }));
        }

        return model;
    }

    /**
     * Signum's ImportAll: give each conflict the entity of the same type and the same name in this database
     * (FindAlternative), or none, print it, and import. Signum's non-interactive import of a whole file.
     */
    export async function importAll(content: string, log: (line: string) => void = console.log): Promise<UserAssetPreviewModel> {
        const model = await preview(content);
        for (const line of model.lines) {
            log(`${EntityAction[line.action].toUpperCase()} ${line.type}: ${line.text}`);
            for (const lc of line.liteConflicts) {
                lc.to = await database.withSameToString(lc.from);
                log(` LiteConflict: ${keyLong(lc.from)} -> ${lc.to == null ? "Not found" : keyLong(lc.to)}`);
            }
        }
        await importAssets(content, model);
        return model;
    }

    /** Signum's SolveAllConflicts: every conflict resolves to the entity with the same name, or to none. */
    export async function solveAllConflicts(model: UserAssetPreviewModel): Promise<void> {
        for (const line of model.lines)
            for (const lc of line.liteConflicts ?? [])
                lc.to = await database.withSameToString(lc.from);
    }

    /** What the importer reads from the database, in one place so a test can stand in for it. */
    export interface ImportDatabase {
        typeCaches(): Promise<TypeCaches>;
        symbols(): Promise<SymbolCaches>;
        /** By name. */
        roles(): Promise<Map<string, Lite<RoleEntity>>>;
        /** The name of each lite's row, null when there is none. */
        toStrings(lites: Lite<Entity>[]): Promise<(string | null)[]>;
        /** The one row of the lite's type with the lite's name (Signum's WithSameToString). */
        withSameToString(lite: Lite<Entity>): Promise<Lite<Entity> | null>;
    }

    export const database: ImportDatabase = {
        typeCaches: () => TypeLogic.caches(),
        symbols: () => SymbolLogic.allCaches(),
        roles: async () => new Map((await table(RoleEntity).toArray()).map(r => [r.name, r.toLite() as Lite<RoleEntity>])),
        toStrings: lites => toStrings(lites),
        withSameToString: async lite => {
            const name = lite.toString();
            const found = await table(lite.entityType).filter(q(a => a.toString() == name)).map(q(a => a.toLite())).toArray();
            if (found.length > 1)
                throw new Error(`${found.length} ${lite.entityType.name} rows are named '${name}'`);
            return found[0] ?? null;
        },
    };

    // ---- Import --------------------------------------------------------------------------------------

    export async function importAssets(content: string, model: UserAssetPreviewModel): Promise<void> {
        const parsedByGuid = parseByGuid(content);
        // Signum's ImporterContext: an existing asset is rewritten only when its preview line is Different
        // AND ticked — an Identical one (or one missing from the model) is kept as it is.
        const overrideByGuid = new Map<string, boolean>();
        const conflicts: LiteConflicts = new Map();
        for (const l of model.lines) {
            if (l.action === EntityAction.Different)
                overrideByGuid.set(String(l.guid), l.overrideEntity);
            for (const lc of l.liteConflicts ?? [])
                getOrCreate(conflicts, String(l.guid)).set(conflictKey(lc.from, lc.propertyRoute), lc);
        }

        // Materialize every asset first (so cross-references by guid resolve), then save.
        const materialized = new Map<string, IUserAssetEntity>();
        const toWrite = new Set<string>();
        for (const [guid, p] of parsedByGuid) {
            const cfg = registry.get(p.elementName);
            if (cfg == null)
                continue;
            const existing = await cfg.load(guid);
            if (existing != null && overrideByGuid.get(guid) !== true) {
                materialized.set(guid, existing); // keep the DB one for cross-refs, don't overwrite
                continue;
            }
            const entity = existing ?? cfg.create();
            // Set the uuid PK to the incoming identity so a re-import overwrites the same row across DBs
            // (the asset's identity IS its uuid primary key).
            entity.id = guid;
            materialized.set(guid, entity);
            toWrite.add(guid);
        }

        // Signum imports in ONE transaction, and its ImporterContext.GetEntity builds an asset depth-first, so
        // every asset it references is saved before it. Here: fill every asset, recording which other assets
        // it reads through ctx.getEntity, then save each one after the assets it references.
        //
        // An asset whose fromXml SAVES as it goes (the Workflow, which writes its pools, lanes and nodes) cannot wait
        // for that: it asks `ensureSaved` for the assets it is about to point at, and they are filled and saved there
        // and then — Signum's depth-first GetEntity, for the one importer that needs it.
        await Transaction.create(async () => {
            const references = new Map<string, Set<string>>();
            let filling: string | undefined;
            const filled = new Set<string>();
            const saved = new Set<string>();
            const visiting = new Set<string>();

            const ctx = await fromXmlContext(false, materialized, {
                onReference: guid => {
                    if (filling != null && guid !== filling)
                        references.get(filling)!.add(guid);
                },
                parseLite: (key, route, parse) => resolveConflict(conflicts, filling, key, route, parse),
                ensureSaved: async guids => {
                    for (const guid of guids) {
                        await fill(guid);
                        await saveAfterReferences(guid);
                    }
                },
            });

            // `filling` is restored afterwards: an ensureSaved fills another asset in the middle of this one.
            async function fill(guid: string): Promise<void> {
                if (!toWrite.has(guid) || filled.has(guid))
                    return;
                filled.add(guid);
                references.set(guid, new Set());
                const p = parsedByGuid.get(guid)!;
                const outer = filling;
                filling = guid;
                try {
                    const entity = materialized.get(guid)!;
                    await registry.get(p.elementName)!.fromXml(entity, p.obj, { ...ctx, asset: entity });
                    fromXmlMixins(entity, p.obj, ctx);
                } finally {
                    filling = outer;
                }
            }

            async function saveAfterReferences(guid: string): Promise<void> {
                if (saved.has(guid) || visiting.has(guid) || !toWrite.has(guid))
                    return;
                visiting.add(guid);
                for (const referenced of references.get(guid) ?? [])
                    await saveAfterReferences(referenced);
                await registry.get(parsedByGuid.get(guid)!.elementName)!.save(materialized.get(guid)!);
                saved.add(guid);
            }

            for (const guid of parsedByGuid.keys())
                await fill(guid);

            for (const guid of toWrite)
                await saveAfterReferences(guid);

            // After the assets: a translation is keyed by its owner's id and its row's.
            await ctx.translations.save();
        });
    }

    export interface FromXmlContextOptions {
        /** Every asset read through `getEntity`. */
        onReference?: (guid: string) => void;
        /** Stands between a fromXml and the parse of a lite key, which it is handed as `parse`. */
        parseLite?: (liteKey: string, route: string | undefined,
            parse: (liteKey: string) => Lite<Entity> | undefined) => Lite<Entity> | undefined;
        /** See {@link IFromXmlContext.ensureSaved}. */
        ensureSaved?: (guids: readonly string[]) => Promise<void>;
    }

    export async function fromXmlContext(isPreview: boolean, materialized: Map<string, IUserAssetEntity>,
        options: FromXmlContextOptions = {}): Promise<IFromXmlContext> {
        const roles = await database.roles();
        const symbols = await database.symbols();
        const parse = (liteKey: string): Lite<Entity> | undefined => parseLiteKey(liteKey, roles, symbols);
        const { onReference, parseLite, ensureSaved } = options;
        return {
            isPreview,
            binary: inlineBinaryStore,
            translations: new TranslationQueue(),
            typeCaches: await database.typeCaches(),
            symbols,
            getQuery: queryKey => getQueryByKey(queryKey),
            tryGetQuery: queryKey => tryGetQueryByKey(queryKey),
            getType: cleanName => getTypeByCleanName(cleanName, true)!,
            tryGetType: cleanName => getTypeByCleanName(cleanName, false),
            getEntity: reference => {
                const e = materialized.get(referencedGuid(reference) ?? reference);
                if (e == null)
                    throw new Error(`UserAssets import: referenced asset '${reference}' not found in file`);
                onReference?.(String(e.id));
                return e;
            },
            parseLite: (liteKey, route) => parseLite != null ? parseLite(liteKey, route, parse) : parse(liteKey),
            ensureSaved: async guids => {
                if (!isPreview && ensureSaved != null)
                    await ensureSaved(guids);
            },
        };
    }
}

// ---- lite conflicts ------------------------------------------------------------------------------------

/** Per asset guid, its conflicts by {@link conflictKey}. */
type LiteConflicts = Map<string, Map<string, LiteConflictEmbedded>>;

export interface ReadLite {
    guid: string;
    route: string;
    /** The key as the file wrote it. */
    key: string;
    /** What the key parsed to here: the file's lite, a role / symbol found by its name, or nothing. */
    parsed: Lite<Entity> | undefined;
}

/** Signum keys a conflict by (from, route), `from` compared as a lite is: by type and id. */
function conflictKey(from: Lite<Entity>, route: string): string {
    return `${cleanTypeName(from.entityType)};${String(from.id)}|${route}`;
}

function keyLong(lite: Lite<Entity>): string {
    return `${cleanTypeName(lite.entityType)};${String(lite.id)};${lite.toString()}`;
}

/**
 * Signum's PreviewContext.ParseLite, for every lite the fill read at once: a lite is in conflict when this
 * database has no row for it, or has it under another id or another name, and the conflict proposes what it
 * has (TryRetrieveLite — a role or a symbol is found by its name, as AuthLogic.TryGetRole finds a role) or
 * nothing. A key written without a name is not compared by name.
 */
export async function findLiteConflicts(read: readonly ReadLite[]): Promise<LiteConflicts> {
    const result: LiteConflicts = new Map();
    const byId = read.filter(r => !resolvedByName(r.key));
    const names = await UserAssetsImporter.database.toStrings(byId.map(r => parseFileLite(r.key)));
    const dbName = new Map(byId.map((r, i) => [r, names[i]]));

    for (const r of read) {
        const from = parseFileLite(r.key);
        const fileName = keyToStr(r.key);
        let to: Lite<Entity> | null;
        if (resolvedByName(r.key))
            to = r.parsed ?? null;
        else {
            const name = dbName.get(r)!;
            to = name == null ? null : new LiteImp(from.id, from.entityType, name);
        }

        const conflict = to == null || String(to.id) !== String(from.id)
            || (fileName !== "" && to.toString() !== fileName);
        if (!conflict)
            continue;

        getOrCreate(result, r.guid).set(conflictKey(from, r.route), LiteConflictEmbedded.create({
            propertyRoute: r.route,
            from,
            to,
        }));
    }
    return result;
}

function resolvedByName(liteKey: string): boolean {
    const t = parseFileLite(liteKey).entityType;
    return keyToStr(liteKey) !== "" && (t === RoleEntity || t.prototype instanceof Symbol);
}

/** Signum's ImporterContext.ParseLite: the conflict's answer for this lite of this asset, if it has one. */
function resolveConflict(conflicts: LiteConflicts, guid: string | undefined, liteKey: string, route: string | undefined,
    parse: (liteKey: string) => Lite<Entity> | undefined): Lite<Entity> | undefined {
    const conflict = guid == null ? undefined
        : conflicts.get(guid)?.get(conflictKey(parseFileLite(liteKey), route ?? ""));
    if (conflict != null)
        return conflict.to ?? undefined;
    return parse(liteKey);
}

function getOrCreate<K, V>(map: Map<K, Map<string, V>>, key: K): Map<string, V> {
    let m = map.get(key);
    if (m == null)
        map.set(key, m = new Map());
    return m;
}

// ---- helpers -------------------------------------------------------------------------------------------

export interface ParsedAsset {
    elementName: string;
    guid: string;
    obj: Record<string, unknown>;
}

export function parseAssets(content: string): ParsedAsset[] {
    // Every ELEMENT is an array (a single child reads like many), but an ATTRIBUTE stays a scalar: wrapped
    // as `["true"]` it passes String()/Number() but fails every `v === "true"` check, and each boolean
    // attribute silently imported as false.
    // allowBooleanAttributes: files exported before the builder fix carry a bare `IsQueryCached`.
    const parser = new XMLParser({
        attributeNamePrefix: ATTR, ignoreAttributes: false, allowBooleanAttributes: true,
        isArray: (_name, _jpath, _isLeafNode, isAttribute) => !isAttribute,
    });
    const root = parser.parse(content) as Record<string, unknown>;
    // A one-file export wraps its assets in <Entities>; a sync-folder file IS its one asset element.
    const entities = root["Entities"] != null
        ? ((root["Entities"] as unknown[])[0] ?? {}) as Record<string, unknown>
        : Object.fromEntries(Object.entries(root).filter(([name]) => !name.startsWith("?")));
    const result: ParsedAsset[] = [];
    for (const [elementName, list] of Object.entries(entities)) {
        if (elementName.startsWith(ATTR))
            continue;
        for (const obj of list as Record<string, unknown>[])
            result.push({ elementName, guid: String(obj[ATTR + "Guid"] ?? obj["Guid"] ?? ""), obj });
    }
    return result;
}

function parseByGuid(content: string): Map<string, { elementName: string; obj: Record<string, unknown> }> {
    const parsedByGuid = new Map<string, { elementName: string; obj: Record<string, unknown> }>();
    for (const p of parseAssets(content))
        parsedByGuid.set(p.guid, p);
    return parsedByGuid;
}

function tryGetQueryByKey(queryKey: string): QueryEntity | undefined {
    // Resolved from the QueryEntity cache would be ideal; a direct fetch keeps this self-contained.
    // (Synchronous on purpose — callers already run inside the async import.)
    return queryEntityCache.get(queryKey) ?? queryEntityCache.get(currentCleanName(queryKey));
}

function getQueryByKey(queryKey: string): QueryEntity {
    const q = tryGetQueryByKey(queryKey);
    if (q == null)
        throw new Error(`UserAssets import: query '${queryKey}' is not registered in this database`);
    return q;
}

function getTypeByCleanName(cleanName: string, orThrow: boolean): Lite<TypeEntity> | undefined {
    const t = typeEntityCache.get(cleanName) ?? typeEntityCache.get(currentCleanName(cleanName));
    if (t == null) {
        if (orThrow)
            throw new Error(`UserAssets import: type '${cleanName}' does not exist in this database`);
        return undefined;
    }
    // Fat: a reader that stores the TypeEntity itself (a workflow evaluator's mainEntityType) reads `.entity`.
    return t.toLite(true) as Lite<TypeEntity>;
}

/**
 * What this application calls the type a STORED name refers to. A user-asset file outlives a rename: it
 * may carry the name Signum gave a type altea renamed (`@legacyClassName`), or the one altea itself gave
 * it before a rename — and `resolveCleanType` resolves every spelling of a type to the one class, whose
 * clean name is what the database has. Unresolvable names pass through unchanged, so the error above
 * still names what the file actually said.
 */
function currentCleanName(name: string): string {
    const ctor = resolveCleanType(name);
    return ctor == undefined ? name : cleanTypeName(ctor);
}

/**
 * Signum's ImporterContext.ParseLite over Lite.Parse: a "CleanType;id;toStr" key (or the legacy
 * "CleanType|guid" FixLegacyLiteKey reads). A ROLE is resolved by its name — `AuthLogic.TryGetRole(toStr)`
 * — since role ids differ between databases; a symbol by its key for the same reason; anything else
 * keeps the file's id.
 */
function parseLiteKey(liteKey: string, roles: Map<string, Lite<RoleEntity>>, symbols: SymbolCaches): Lite<Entity> | undefined {
    const parsed = parseFileLite(liteKey);
    const toStr = keyToStr(liteKey);
    if (parsed.entityType === RoleEntity && toStr !== "")
        return roles.get(toStr);
    // A SYMBOL's id is per database too; its toStr is its key, which Signum's symbols are found by.
    if (toStr !== "" && parsed.entityType.prototype instanceof Symbol)
        return symbols.of(parsed.entityType as unknown as Type<Symbol>).tryToSymbol(toStr)?.toLite();
    return parsed;
}

/** The lite exactly as the file wrote it (Signum's Lite.Parse). */
function parseFileLite(liteKey: string): Lite<Entity> {
    const key = fixLegacyLiteKey(liteKey);
    const second = key.indexOf(";", key.indexOf(";") + 1);
    const parsed = Lite.parse(second < 0 ? key : key.slice(0, second));
    return new LiteImp(parsed.id, parsed.entityType, keyToStr(liteKey));
}

function keyToStr(liteKey: string): string {
    const key = fixLegacyLiteKey(liteKey);
    const second = key.indexOf(";", key.indexOf(";") + 1);
    return second < 0 ? "" : key.slice(second + 1);
}

/** Signum's FixLegacyLiteKey: an old "CleanType|guid" key becomes "CleanType;guid". */
function fixLegacyLiteKey(liteKey: string): string {
    if (liteKey.includes(";") || !liteKey.includes("|"))
        return liteKey;
    const id = liteKey.slice(liteKey.indexOf("|") + 1);
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
        ? liteKey.slice(0, liteKey.indexOf("|")) + ";" + id
        : liteKey;
}

// Small caches the SYNCHRONOUS `fromXml` resolves query keys / type names through, made current by
// `warmUserAssetCaches` at each import's async boundary. Replaced whole, never cleared and refilled: requests
// run this concurrently (the sync panel asks for every asset's status at once).
let queryEntityCache = new Map<string, QueryEntity>();
let typeEntityCache = new Map<string, TypeEntity>();

interface EntityCaches { queries: Map<string, QueryEntity>; types: Map<string, TypeEntity> }

async function loadEntityCaches(): Promise<EntityCaches> {
    return {
        queries: new Map((await table(QueryEntity).toArray() as QueryEntity[]).map(q => [q.key, q])),
        types: new Map((await table(TypeEntity).toArray() as TypeEntity[]).map(t => [t.cleanName, t])),
    };
}

// Read once and kept until a query or type row changes (UserAssetLogic.start registers it); without it every
// import re-reads both tables.
let entityCachesLazy: ResetLazy<EntityCaches> | undefined;

export function registerUserAssetCaches(sb: SchemaBuilder): void {
    entityCachesLazy = sb.globalLazy(loadEntityCaches, { invalidateWith: [QueryEntity, TypeEntity], name: "UserAssets query / type entities" });
}

export async function warmUserAssetCaches(): Promise<void> {
    const caches = entityCachesLazy != null ? await entityCachesLazy.value() : await loadEntityCaches();
    queryEntityCache = caches.queries;
    typeEntityCache = caches.types;
}
