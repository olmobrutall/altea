import "@altea/altea/server"; // installs Entity.save()/delete()
import { type FluentOperations } from "@altea/altea/server/fluentOperations";
import "@altea/altea/server/dynamicQuery/fluentIncludeQuery"; // FluentInclude.withQuery
import type { SchemaBuilder } from "@altea/altea/server/schema";
import { table } from "@altea/altea/server/table";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import { retrieve, deleteList } from "@altea/altea/server/Database";
import type { ResetLazy } from "@altea/altea/server/resetLazy";
import type { Entity, Type } from "@altea/altea/data/entity";
import type { Lite } from "@altea/altea/data/lite";
import { TypeLogic } from "@altea/altea/server/typeLogic";
import { Enum } from "@altea/altea/data/enum";
import { UserAssetLogic } from "@altea/altea-user-assets/server/UserAssetLogic";
import { UserAssetOwnerAuth } from "@altea/altea-user-assets/server/UserAssetOwnerAuth";
import type { IToXmlContext, IFromXmlContext } from "@altea/altea-user-assets/server/UserAssetsImportExport";
import type { TypeConditionSymbol } from "@altea/altea-auth/data/Rules";
import {
    DashboardEntity, DashboardOperation, DashboardEntity_Part, DashboardEmbedededInEntity, type IPartEntity,
} from "../data/Dashboard";
import type { CachedQueryEntity } from "../data/CachedQuery";
import { DashboardEntity_TokenEquivalenceGroup } from "../data/Dashboard";
import { TextPartEntity, ToolbarMenuPartEntity, SeparatorPartEntity, HealthCheckPartEntity, CustomPartEntity } from "../data/Parts";
import { isOwnedPart } from "@altea/altea/data/propertyRoute";
import { TypeConditionLogic } from "@altea/altea-auth/server/TypeConditionLogic";
import { registerDashboardXml, registerBasePartsXml } from "./DashboardXml";
import type { CachedQueryDefinition } from "./CachedQueryDefinitions";
import { DashboardServer } from "./DashboardServer";
import { DashboardLite } from "../data/Dashboard";
import { autocompleteLites } from "@altea/altea/server/dynamicQuery/autoCompleteUtils";
import { OmniboxParser } from "@altea/altea-omnibox/server/OmniboxParser";
import { DashboardOmniboxResultGenerator } from "./DashboardOmniboxResultGenerator";
import { ToolbarLogic } from "@altea/altea-toolbar/server/ToolbarLogic";
import { PermissionLogic } from "@altea/altea/server/permissionLogic";
import { DashboardPermission } from "../data/Dashboard";
import { PropertyRoute } from "@altea/altea/data/propertyRoute";
import { PropertyRouteTranslationLogic } from "@altea/altea/server/propertyRouteTranslation";

// Port of Signum's DashboardLogic.Start (Signum.Dashboard/DashboardLogic.cs). Registers the Dashboard
// entity + its Save/Delete/Clone operations + query, the in-memory cache (Signum's ResetLazy GlobalLazy),
// the XML (de)serializer, the part registry other modules extend, and — when a web host is present — the
// HTTP surface.
//
// altea divergences, documented inline:
//  - Signum's `PartNames` dictionary (XML element name → part type) becomes a richer PART REGISTRY here:
//    each part type registers its XML (de)serializer AND its clone, because altea keeps `IPartEntity.Clone/
//    ToXml/FromXml` off the isomorphic entity. Other modules register their parts from their own Logic.start
//    (Signum did it inside `sb.Schema.WhenIncluded<DashboardEntity>`).
//  - Signum's server `ParseData` on Retrieved / AfterDeserialization is dropped: altea resolves query tokens
//    CLIENT-side, so the server never materialises a QueryToken from the stored tokenString.
//  - Owner scoping IS ported (registerUserTypeCondition / registerRoleTypeCondition below + the in-memory
//    visibility filter every lookup applies), but altea needs no per-part mirroring of the conditions: a Part
//    inherits its owner's rules structurally — see @altea/altea-user-assets' UserAssetOwnerAuth.
//  - The "a client just looked at this dashboard" scopes Signum reports through
//    ViewLogLogic.LogView go through the CORE seam (ExecutionMode.apiRetrievedScope), so this module needs
//    no dependency on @altea/altea-view-log. The TOOLBAR content config IS
//    registered (a Dashboard can be a toolbar element).

// ---- The part registry (Signum's DashboardLogic.PartNames + the per-entity Clone/ToXml/FromXml) ---------

export interface DashboardPartConfig<T extends IPartEntity = IPartEntity> {
    /** The part's entity ctor (Signum's `typeof(TextPartEntity)` in PartNames). */
    type: Type<T>;
    /** The XML element name Signum's ToXml wrote ("TextPart", "UserQueryPart", …). */
    elementName: string;
    /** Signum's `IPartEntity.Clone()` — a fresh, unsaved copy (used by the Clone operation). */
    clone(part: T): T;
    /** Signum's `IPartEntity.ToXml(ctx)`. */
    toXml(part: T, ctx: IToXmlContext): Record<string, unknown> | Promise<Record<string, unknown>>;
    /** Signum's `IPartEntity.FromXml(element, ctx)`; `part` is a fresh instance of `type`. */
    fromXml(part: T, xml: Record<string, unknown>, ctx: IFromXmlContext): void | Promise<void>;
    /**
     * Signum's `DashboardLogic.OnGetCachedQueryDefinition.Register(...)` — which queries this part needs
     * in a dashboard SNAPSHOT, and whether clicking it cross-filters its interaction group. A part with no
     * query (free text, a separator, an image) omits it, which is Signum's `Enumerable.Empty`.
     *
     * It lives on the part CONFIG rather than in a registry of its own because it is one more thing a
     * module knows about its own part, exactly like its XML — and a part that forgets it simply cannot be
     * cached, instead of failing at regeneration time.
     */
    getCachedQueryDefinitions?(part: T, panelPart: DashboardEntity_Part): CachedQueryDefinition[];
}

const partRegistry = new Map<string /*elementName*/, DashboardPartConfig>();

/** Every registered part config, for the callers that walk them all (the snapshot regeneration). */
export function partConfigs(): DashboardPartConfig[] {
    return [...partRegistry.values()];
}

export namespace DashboardLogic {

    // Signum's `ResetLazy<FrozenDictionary<Lite<DashboardEntity>, DashboardEntity>> Dashboards`.
    export let dashboardsLazy: ResetLazy<DashboardEntity[]> = null!;

    /**
     * The snapshot rows of a dashboard, or none.
     *
     * A SEAM rather than a direct call, because CachedQuery is an OPTIONAL half here: its table is included
     * by `CachedQueryLogic.start`, which the APP calls (it has to choose where the files live). Signum needs
     * no such seam — DashboardLogic.Start always includes CachedQueryEntity — but here querying a table
     * nothing included would fail, so the route asks this instead and gets an empty list when the module is
     * absent.
     */
    export let cachedQueriesProvider: ((db: DashboardEntity) => Promise<CachedQueryEntity[]>) | undefined;

    /** Signum's `DashboardLogic.PartNames.AddRange(…)` + the part's ToXml/FromXml/Clone, in one call.
     *  A module registers its parts from its own `XxxLogic.start` (see altea-user-queries / altea-chart). */
    export function registerPart<T extends IPartEntity>(config: DashboardPartConfig<T>): void {
        partRegistry.set(config.elementName, config);
    }

    /** Signum's `DashboardLogic.GetPart` lookup half: the config for an XML element name. */
    export function partConfigForElement(elementName: string): DashboardPartConfig {
        const c = partRegistry.get(elementName);
        if (c == null)
            throw new Error(`Dashboard: no part registered for XML element '${elementName}'`);
        return c;
    }

    /** The config for a live part entity (used by ToXml + the Clone operation). */
    export function partConfigForEntity(part: IPartEntity): DashboardPartConfig {
        for (const c of partRegistry.values())
            if (part instanceof c.type)
                return c;
        throw new Error(`Dashboard: part type '${part.constructor.name}' is not registered (DashboardLogic.registerPart)`);
    }

    export function registeredParts(): DashboardPartConfig[] {
        return [...partRegistry.values()];
    }

    export function start(sb: SchemaBuilder): void {
        if (sb.alreadyDefined(start))
            return;

        // Signum's `PermissionLogic.RegisterPermissions(DashboardPermission.ViewDashboard)`.
        PermissionLogic.registerPermissions(DashboardPermission.ViewDashboard);

        // Shared user-asset infrastructure (permission + import/export HTTP surface).
        UserAssetLogic.start(sb);

        // `isOpen` is the panel's CURRENT expanded state, which only the browser has an opinion about —
        // Signum marks it [Ignore]. Before the include, as the ordering rule requires.
        sb.settings.ignoreFieldRoute(DashboardEntity_Part, q(p => p.isOpen));

        sb.include(DashboardEntity)
            .withOperations(registerDashboardOperations)
            .withQuery();

        // Signum's DashboardGraph: Save / Delete / Clone (RegenerateCachedQueries is registered by CachedQueryLogic).

        // The base parts Signum registers in DashboardLogic.Start's PartNames block.
        registerBasePartsXml();
        // How a DashboardEntity itself is (de)serialized to/from XML (Signum keeps ToXml/FromXml on the
        // entity; altea uses a per-type registry — see UserAssetsImportExport.server).
        registerDashboardXml();

        // The TOOLBAR content config for a Dashboard element (Signum's ToolbarContentConfig inside
        // `WhenIncluded<ToolbarEntity>`). Inert when the toolbar module is not started.
        ToolbarLogic.registerContentConfig(DashboardEntity, {
            defaultLabel: async lite => {
                const e = await cachedDashboard(lite);
                // Signum's TranslatedField(e, a => a.DisplayName): the current culture's name.
                return PropertyRouteTranslationLogic.translatedField(e.toLite(), PropertyRoute.root(DashboardEntity).add("displayName"), e.displayName) ?? e.displayName;
            },
            isAuthorized: async lite => await ToolbarLogic.inMemoryFilter(await cachedDashboard(lite)),
        });

        // Signum's GlobalLazy over all dashboards, invalidated on any DashboardEntity change; the cache
        // backs the /home + /forEntityType lookups. A plain table read is enough: EVERY query is completed
        // by EntityCompleter (QueryBinder.bindQuery), whose visitFieldEntityArray realises each @part
        // collection as a correlated child projection — so the parts, their polymorphic contents and the
        // token-equivalence groups arrive with the row, exactly as `retrieve` would deliver them.
        dashboardsLazy = sb.globalLazy(async () =>
            await table(DashboardEntity).toArray(),
            { invalidateWith: [DashboardEntity] });

        if (sb.webBuilder) {
            DashboardServer.start(sb.webBuilder);
            // The 'dashboard' omnibox suggestion. Inert when the omnibox module is not started.
            OmniboxParser.generators.push(new DashboardOmniboxResultGenerator(autocomplete));
        }
    }

    /** Signum's `DashboardLogic.Autocomplete`: the standalone (entityType == null) dashboards the current
     *  role may read whose TRANSLATED name matches, as lites carrying that name. */
    export async function autocomplete(subString: string, limit: number): Promise<Lite<DashboardEntity>[]> {
        const all = await dashboardsLazy.value();
        const visible = await UserAssetOwnerAuth.filterVisible(all.filter(d => d.entityType == null));
        const route = PropertyRoute.root(DashboardEntity).add("displayName");
        return autocompleteLites(
            visible.map((d): Lite<DashboardEntity> => new DashboardLite(d.id!,
                PropertyRouteTranslationLogic.translatedField(d.toLite(), route, d.displayName) ?? d.displayName,
                d.hideQuickLink)),
            subString, limit);
    }

    /** The cached dashboard behind a lite (Signum's `Dashboards.Value.GetOrCreate(lite)`). */
    async function cachedDashboard(lite: Lite<DashboardEntity>): Promise<DashboardEntity> {
        const all = await dashboardsLazy.value();
        const found = all.find(d => String(d.id) === String(lite.id));
        if (found == null)
            throw new Error(`Dashboard '${String(lite.id)}' not found`);
        return found;
    }

    // ---- Owner scoping (Signum's DashboardLogic.RegisterUserTypeCondition / RegisterRoleTypeCondition) --

    /** Signum's `DashboardLogic.RegisterUserTypeCondition(sb, typeCondition)` — this dashboard belongs to the
     *  current USER. Outside legacy mode the parts inherit it structurally (see @altea/altea-user-assets'
     *  UserAssetOwnerAuth); under it they are Signum's entities and get it per type (registerPartsTypeCondition). */
    export function registerUserTypeCondition(typeCondition: TypeConditionSymbol): void {
        UserAssetOwnerAuth.registerUserTypeCondition(typeCondition, DashboardEntity);
        registerPartsTypeCondition(typeCondition);
    }

    /** Signum's `DashboardLogic.RegisterRoleTypeCondition(sb, typeCondition)` — this dashboard is global (no
     *  owner) or owned by one of the current user's roles. */
    export function registerRoleTypeCondition(typeCondition: TypeConditionSymbol): void {
        UserAssetOwnerAuth.registerRoleTypeCondition(typeCondition, DashboardEntity);
        registerPartsTypeCondition(typeCondition);
    }

    /** The tail of Signum's `RegisterTypeCondition`: the token equivalence groups and this module's five parts. */
    function registerPartsTypeCondition(typeCondition: TypeConditionSymbol): void {
        if (!isOwnedPart(DashboardEntity_TokenEquivalenceGroup))
            declarePartCondition(typeCondition, DashboardEntity_TokenEquivalenceGroup);

        registerTypeConditionForPart(typeCondition, TextPartEntity);
        registerTypeConditionForPart(typeCondition, ToolbarMenuPartEntity);
        registerTypeConditionForPart(typeCondition, SeparatorPartEntity);
        registerTypeConditionForPart(typeCondition, HealthCheckPartEntity);
        registerTypeConditionForPart(typeCondition, CustomPartEntity);
    }

    /**
     * Signum's `DashboardLogic.RegisterTypeConditionForPart<T>(typeCondition)`. The user-query and chart
     * modules call it for their own parts.
     *
     * LEGACY MODE only. Outside it a part content is OWNED and governed by its dashboard's rules, so it has no
     * conditions of its own (isOwnedPart); under it, it is a Signum Part entity with its own rules, which name
     * the owner conditions (BPMPortal's AuthRules.xml: `RoleEntities` on CombinedUserChartPart). See
     * {@link declarePartCondition} for how those are honoured.
     */
    export function registerTypeConditionForPart<T extends Entity & IPartEntity>(typeCondition: TypeConditionSymbol, partType: Type<T>): void {
        if (isOwnedPart(partType))
            return;
        declarePartCondition(typeCondition, partType);
    }

    /**
     * DECLARED, never deciding. A part content (and a dashboard's token-equivalence group) cannot be
     * retrieved alone — it is reached through its dashboard, whose own condition already decided — so the
     * condition is registered only so the rules that name it (AuthRules.xml) import and round-trip, and it
     * holds for every row: true in SQL and in memory, no binding, no fill. Signum evaluates it ("a dashboard
     * holding this part is in the condition"); altea does not repeat on the part what the dashboard settled.
     */
    function declarePartCondition<T extends Entity>(typeCondition: TypeConditionSymbol, partType: Type<T>): void {
        // A standalone read would see every row — which is why a Part is never retrieved on its own
        // (StandaloneRetrieval, on the generic entity routes).
        TypeConditionLogic.registerCompile<T>(typeCondition, partType, q(_ => true));
    }

    // ---- Lookups (Signum's GetHomePageDashboard / GetDashboards / GetEmbeddedDashboards) --------------
    //
    // Every lookup below serves from `dashboardsLazy`, whose factory runs in ExecutionMode.global — so the
    // row-level query filter never saw those reads and each lookup must apply the in-memory visibility filter
    // itself, exactly as Signum's `Schema.Current.GetInMemoryFilter<DashboardEntity>(userInterface: false)`.

    /** Signum's GetDashboardDefault / GetHomePageDashboard: the highest-priority standalone dashboard the
     *  current role may read (optionally matched by `key`). */
    export async function getHomePageDashboard(key?: string): Promise<DashboardEntity | undefined> {
        const all = await dashboardsLazy.value();
        const candidates = all
            .filter(d => (!key || d.key === key) && d.entityType == null && d.dashboardPriority != null)
            .sort((a, b) => (b.dashboardPriority as number) - (a.dashboardPriority as number));

        const result = (await UserAssetOwnerAuth.filterVisible(candidates))[0];
        if (result == null)
            return undefined;

        // Signum's `using (ViewLogLogic.LogView(result.ToLite(), "GetHomePageDashboard"))`.
        const after = await ExecutionMode.apiRetrievedScope(result.toLite(), "GetHomePageDashboard");
        await after?.();
        return result;
    }

    /** Signum's GetDashboards(): every standalone dashboard the current role may read, as lites (the
     *  DashboardLite carries the display name + hideQuickLink — see data/Dashboard.ts). */
    export async function getDashboards(): Promise<Lite<DashboardEntity>[]> {
        const all = await dashboardsLazy.value();
        const visible = await UserAssetOwnerAuth.filterVisible(all.filter(d => d.entityType == null));
        return visible.map(d => d.toLite() as Lite<DashboardEntity>);
    }

    /** Signum's GetDashboards(Type entityType) / GetDashboardsModel: the dashboards scoped to (and offered
     *  as quick-links of) one entity type. altea matches by the TypeEntity's clean name. */
    export async function getDashboardsForEntityType(typeCleanName: string): Promise<Lite<DashboardEntity>[]> {
        return (await getDashboardsEntity(typeCleanName)).map(d => d.toLite() as Lite<DashboardEntity>);
    }

    /** Signum's GetEmbeddedDashboards(Type): the entity-scoped dashboards that render INSIDE the entity's
     *  own view (Top / Bottom / Tab), highest priority first. */
    export async function getEmbeddedDashboards(typeCleanName: string): Promise<DashboardEntity[]> {
        return (await getDashboardsEntity(typeCleanName))
            .filter(d => d.embeddedInEntity != null
                && Enum.toName(DashboardEmbedededInEntity, d.embeddedInEntity) !== "None")
            .sort((a, b) => ((b.dashboardPriority ?? 0) as number) - ((a.dashboardPriority ?? 0) as number));
    }

    /** altea-only (see DashboardServer's `/embeddedTypes`): the clean names of the entity types that have at
     *  least one dashboard embedded in their own view — the client needs it BEFORE any entity is opened. Only
     *  dashboards the current role may read count, so a user with no embedded dashboard of their own gets no
     *  widget at all. */
    export async function getEmbeddedDashboardTypeNames(): Promise<string[]> {
        const all = await dashboardsLazy.value();
        const embedded = await UserAssetOwnerAuth.filterVisible(all
            .filter(d => d.entityType != null && d.embeddedInEntity != null
                && Enum.toName(DashboardEmbedededInEntity, d.embeddedInEntity) !== "None"));

        const typeIds = new Set(embedded.map(d => String(d.entityType!.id)));
        if (typeIds.size === 0)
            return [];

        // TypeLogic's warm cache rather than a full `table(TypeEntity)` read: this answers the client's
        // boot-time `/embeddedTypes` call, and the rows are the same ones.
        return (await TypeLogic.caches()).allTypeEntities().filter(t => typeIds.has(String(t.id))).map(t => t.cleanName);
    }

    /** Signum's GetDashboardsEntity(Type) — entity-type-scoped dashboards the current role may read. */
    export async function getDashboardsEntity(typeCleanName: string): Promise<DashboardEntity[]> {
        // The TypeEntity id comes from TypeLogic's warm type↔id caches, not from a
        // `table(TypeEntity).filter(t => t.cleanName == …)` read: this runs per request, and the row that
        // query returned is the very one the cache already holds.
        const typeId = (await TypeLogic.caches()).tryTypeToIdByName(typeCleanName);
        if (typeId == null)
            return [];

        const all = await dashboardsLazy.value();
        return await UserAssetOwnerAuth.filterVisible(
            all.filter(d => d.entityType != null && String(d.entityType.id) === String(typeId)));
    }

    /** Signum's RetrieveDashboard(lite): the full dashboard graph the page route serves — undefined when the
     *  current role may not read it (Signum threw EntityNotFoundException; the route answers 404). */
    export async function retrieveDashboard(id: string): Promise<DashboardEntity | undefined> {
        const all = await dashboardsLazy.value();
        const cached = all.find(d => String(d.id) === String(id));
        if (cached == null)
            return undefined;

        if (!await UserAssetOwnerAuth.isVisible(cached))
            return undefined;

        // Signum's `using (ViewLogLogic.LogView(dashboard, "Dashboard"))` — reported through the CORE seam
        // here, so this module needs no dependency on the (optional) view-log one.
        const after = await ExecutionMode.apiRetrievedScope(cached.toLite(), "Dashboard");
        await after?.();
        return cached;
    }

    // ---- Clone (Signum's DashboardEntity.Clone + PanelPartEmbedded.Clone + IPartEntity.Clone) --------

    export function cloneDashboard(db: DashboardEntity): DashboardEntity {
        const clone = DashboardEntity.create({
            entityType: db.entityType,
            embeddedInEntity: db.embeddedInEntity,
            owner: db.owner,
            dashboardPriority: db.dashboardPriority,
            autoRefreshPeriod: db.autoRefreshPeriod,
        });
        clone.displayName = `Clone ${db.displayName}`;
        clone.hideDisplayName = db.hideDisplayName;
        clone.combineSimilarRows = db.combineSimilarRows;
        clone.key = db.key;
        clone.iconName = db.iconName;
        clone.iconColor = db.iconColor;
        clone.titleColor = db.titleColor;
        clone.parts = (db.parts ?? []).map(clonePart);
        // Signum's Clone() does NOT copy TokenEquivalencesGroups (a virtual MList) — matched here.
        clone.tokenEquivalencesGroups = [];
        return clone;
    }

    function clonePart(part: DashboardEntity_Part): DashboardEntity_Part {
        const p = DashboardEntity_Part.create({
            title: part.title,
            hideTitle: part.hideTitle,
            tooltip: part.tooltip,
            row: part.row,
            startColumn: part.startColumn,
            columns: part.columns,
            interactionGroup: part.interactionGroup,
            iconName: part.iconName,
            iconColor: part.iconColor,
            titleColor: part.titleColor,
            customColor: part.customColor,
        });
        // `guid` is intentionally left fresh (Signum's comment: a clone is a new instance).
        p.content = partConfigForEntity(part.content).clone(part.content);
        return p;
    }
}

// ---- DashboardEntity's operations (Signum's DashboardLogic.DashboardGraph) ----------------------------

function registerDashboardOperations(op: FluentOperations<DashboardEntity>): void {
    op.withExecute(DashboardOperation.Save, {
        canBeNew: true,
        canBeModified: true,
        // Signum: save, then delete the part CONTENT entities that are no longer referenced. The part ROWS
        // themselves are an owned @part collection, so the save cascade already deletes those; their content
        // is a polymorphic REFERENCE, so it needs the explicit sweep (Signum's WithCascadeDeleteMListBy).
        execute: async db => {
            const oldContents = db.isNew ? [] : (await retrieve(DashboardEntity, db.id)).parts
                ?.map(p => p.content).filter(c => c != null) ?? [];

            await db.save();

            const newContents = (db.parts ?? []).map(p => p.content).filter(c => c != null);
            const toDelete = oldContents.filter(oc =>
                !newContents.some(nc => nc.constructor === oc.constructor && String(nc.id) === String(oc.id)));

            await deleteList(toDelete as Entity[]);
        },
    });

    op.withDelete(DashboardOperation.Delete, {
        delete: async db => {
            const contents = (db.parts ?? []).map(p => p.content).filter(c => c != null);
            await db.delete();
            await deleteList(contents as Entity[]);
        },
    });

    op.withConstructFrom(DashboardEntity, DashboardOperation.Clone, {
        construct: db => DashboardLogic.cloneDashboard(db),
    });
}
