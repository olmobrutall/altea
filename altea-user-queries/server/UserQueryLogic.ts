import "@altea/altea/server"; // installs Entity.save()/delete()
import "@altea/altea/server/fluentOperations"; // FluentInclude.withSave / withDelete
import "@altea/altea/server/dynamicQuery/fluentIncludeQuery"; // FluentInclude.withQuery
import type { SchemaBuilder } from "@altea/altea/server/schema";
import { table } from "@altea/altea/server/table";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import type { ResetLazy } from "@altea/altea/server/resetLazy";
import { TypeLogic } from "@altea/altea/server/typeLogic";
import type { Lite } from "@altea/altea/data/lite";
import { UserQueryEntity, UserQueryLite, UserQueryOperation } from "../data/UserQuery";
import { autocompleteLites } from "@altea/altea/server/dynamicQuery/autoCompleteUtils";
import { OmniboxParser } from "@altea/altea-omnibox/server/OmniboxParser";
import { UserQueryOmniboxResultGenerator } from "./UserQueryOmniboxResultGenerator";
import { QueryAuthLogic } from "@altea/altea-auth/server/QueryAuthLogic";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { UserAssetLogic } from "@altea/altea-user-assets/server/UserAssetLogic";
import { UserAssetOwnerAuth } from "@altea/altea-user-assets/server/UserAssetOwnerAuth";
import type { TypeConditionSymbol } from "@altea/altea-auth/data/Rules";
import { UserQueryServer } from "./UserQueryServer";
import { registerUserQueryXml } from "./UserQueryXml";
import { registerUserQueryDashboardParts } from "./UserQueryDashboardXml";
import { DashboardLogic } from "@altea/altea-dashboard/server/DashboardLogic";
import { UserQueryPartEntity, ValueUserQueryListPartEntity, BigValuePartEntity } from "../data/DashboardParts";
import { ToolbarLogic } from "@altea/altea-toolbar/server/ToolbarLogic";
import { UserQueryTokenSync } from "./UserQueryTokenSync";
import { TokenMigrationLogic } from "@altea/altea-user-assets/server/TokenMigrationLogic";
import { PermissionLogic } from "@altea/altea/server/permissionLogic";
import { UserQueryPermission } from "../data/UserQuery";
import { PropertyRoute } from "@altea/altea/data/propertyRoute";
import { PropertyRouteTranslationLogic } from "@altea/altea/server/propertyRouteTranslation";

// Port of Signum's UserQueryLogic.Start (Signum.UserQueries/UserQueryLogic.cs). Registers the UserQuery
// entity + its Save/Delete operations + query, the in-memory caches (Signum's ResetLazy GlobalLazys), the
// XML (de)serializer, and — when a web host is present — the HTTP surface.
//
// altea divergences, documented inline:
//  - Signum's server `ParseData` on Retrieved is dropped: altea resolves query tokens CLIENT-SIDE, so the
//    server never materialises a QueryToken from the stored tokenString.
//  - Owner scoping IS ported: registerUserTypeCondition / registerRoleTypeCondition below, plus the in-memory
//    visibility filter every lookup applies (see @altea/altea-user-assets' UserAssetOwnerAuth).
//  - The CachedQuery WhenIncluded block is omitted (that extension is not ported); the
//    QueryEntity PreDeleteSqlSync cascade is deferred with them. The DASHBOARD parts (see
//    registerUserQueryDashboardParts) and the TOOLBAR content config ARE registered.

// The registered QueryName lives in the query CONTAINER (`withQuery` registers there); QueryLogic's
// `toQueryName` reads a legacy name-only registry nothing populates, so an unknown key means "not allowed".
async function isQueryKeyAllowed(queryKey: string): Promise<boolean> {
    const queryName = QueryLogic.tryGetQueryNameByKey(queryKey);
    return queryName != null && await QueryAuthLogic.isQueryAllowed(queryName, true);
}

export namespace UserQueryLogic {

    // Signum's `ResetLazy<FrozenDictionary<Lite<UserQueryEntity>, UserQueryEntity>> UserQueries`.
    export let userQueriesLazy: ResetLazy<UserQueryEntity[]> = null!;

    export function start(sb: SchemaBuilder): void {
        // Token migrations (@altea/altea-user-assets): repair this module's stored query tokens when a
        // schema rename invalidates them. GUARDED, because token migrations are opt-in per app — a host
        // that never starts them must not pay for a subscription that can never fire.
        if (TokenMigrationLogic.isStarted())
            UserQueryTokenSync.register();

        if (sb.alreadyDefined(start))
            return;

        // Signum's `PermissionLogic.RegisterPermissions(UserQueryPermission.ViewUserQuery)`.
        PermissionLogic.registerPermissions(UserQueryPermission.ViewUserQuery);

        sb.include(UserQueryEntity)
            .withSave(UserQueryOperation.Save)
            .withConstructFrom(UserQueryEntity, UserQueryOperation.Clone, {
                construct: uq => cloneUserQuery(uq),
            })
            .withDelete(UserQueryOperation.Delete)
            .withQuery();

        // LEGACY MODE: Signum includes the big-value part's table whether or not an application lists it
        // among the dashboard's part types, so a Signum database has the table either way.
        if (sb.settings.legacyMode)
            sb.include(BigValuePartEntity);

        // Start the shared user-asset infrastructure (permission + import/export HTTP surface).
        UserAssetLogic.start(sb);

        // Register how a UserQueryEntity is (de)serialized to/from XML (Signum keeps ToXml/FromXml on the
        // entity; altea uses a per-type registry — see UserAssetsImportExport.server).
        registerUserQueryXml();

        // The three UserQuery DASHBOARD parts: their XML (de)serializer + clone, registered with
        // @altea/altea-dashboard's part registry (Signum did this inside `sb.Schema.WhenIncluded<
        // DashboardEntity>` — in altea the registration is inert until a dashboard actually uses a part, and
        // the part TABLES only exist if the app lists them in DashboardEntity_Part.content's implementedBy).
        registerUserQueryDashboardParts();

        // The TOOLBAR content config for a UserQuery element (Signum's `new ToolbarContentConfig<
        // UserQueryEntity> { … }.Register()` inside `WhenIncluded<ToolbarEntity>`): its label, whether this
        // role may use it, and the query it runs. Registering into the toolbar's registry is INERT when the
        // toolbar module is not started; Signum's `ToolbarLogic.RegisterDelete<UserQueryEntity>` has no
        // counterpart here because ToolbarLogic derives its delete cascades from the content field's
        // @implementedBy list (see ToolbarLogic.start).
        ToolbarLogic.registerContentConfig(UserQueryEntity, {
            defaultLabel: async lite => {
                const e = await getUserQuery(lite);
                // Signum's TranslatedField(e, a => a.DisplayName): the current culture's name.
                return PropertyRouteTranslationLogic.translatedField(e.toLite(), PropertyRoute.root(UserQueryEntity).add("displayName"), e.displayName) ?? e.displayName;
            },
            isAuthorized: async lite => {
                const uq = await getUserQuery(lite);
                return await ToolbarLogic.inMemoryFilter(uq)
                    && await isQueryKeyAllowed(uq.query.key);
            },
            getRelatedQuery: async lite => (await getUserQuery(lite)).query,
        });

        // Signum's GlobalLazy over all user queries, invalidated on any UserQueryEntity change.
        userQueriesLazy = sb.globalLazy(() => table(UserQueryEntity).toArray(),
            { invalidateWith: [UserQueryEntity] });

        if (sb.webBuilder) {
            UserQueryServer.start(sb.webBuilder);
            // The 'saved query' omnibox suggestion. Inert when the omnibox module is not started.
            OmniboxParser.generators.push(new UserQueryOmniboxResultGenerator(autocomplete));
        }
    }

    /** Signum's `UserQueryLogic.Autocomplete`: the global (entityType == null) user queries the current
     *  role may read whose TRANSLATED name matches, as lites carrying that name. */
    export async function autocomplete(subString: string, limit: number): Promise<Lite<UserQueryEntity>[]> {
        const all = await userQueriesLazy.value();
        const visible = await UserAssetOwnerAuth.filterVisible(all.filter(uq => uq.entityType == null));
        const route = PropertyRoute.root(UserQueryEntity).add("displayName");
        return autocompleteLites(
            visible.map((uq): Lite<UserQueryEntity> => new UserQueryLite(uq.id!,
                PropertyRouteTranslationLogic.translatedField(uq.toLite(), route, uq.displayName) ?? uq.displayName,
                uq.hideQuickLink, uq.showTitleAsBreadcrumb)),
            subString, limit);
    }

    // ---- Clone (Signum's UserQueryEntity.Clone) --------------------------------------------------

    /**
     * Signum keeps `Clone()` on the entity; altea puts it in the logic layer, as @altea/altea-dashboard's
     * `cloneDashboard` does — the row clones themselves are isomorphic and live on the row types.
     *
     * Signum's Clone re-runs `GetChartScript().SynchronizeColumns(...)` after copying; the UserQuery has
     * no such step, and neither does altea's UserChart clone (see UserChartLogic.cloneUserChart).
     */
    export function cloneUserQuery(uq: UserQueryEntity): UserQueryEntity {
        return UserQueryEntity.create({
            query: uq.query,
            groupResults: uq.groupResults,
            entityType: uq.entityType,
            hideQuickLink: uq.hideQuickLink,
            showTitleAsBreadcrumb: uq.showTitleAsBreadcrumb,
            includeDefaultFilters: uq.includeDefaultFilters,
            owner: uq.owner,
            displayName: `Clone ${uq.displayName}`,
            createTitle: uq.createTitle,
            appendFilters: uq.appendFilters,
            refreshMode: uq.refreshMode,
            filters: uq.filters.map(f => f.clone()),
            orders: uq.orders.map(o => o.clone()),
            columnsMode: uq.columnsMode,
            columns: uq.columns.map(c => c.clone()),
            paginationMode: uq.paginationMode,
            elementsPerPage: uq.elementsPerPage,
            systemTime: uq.systemTime?.clone() ?? null,
            healthCheck: uq.healthCheck?.clone() ?? null,
            customDrilldowns: uq.customDrilldowns.map(d => d.clone()),
        });
    }

    /** The cached UserQuery behind a lite (Signum's `UserQueries.Value.GetOrCreate(lite)`). */
    async function getUserQuery(lite: Lite<UserQueryEntity>): Promise<UserQueryEntity> {
        const all = await userQueriesLazy.value();
        const found = all.find(uq => String(uq.id) === String(lite.id));
        if (found == null)
            throw new Error(`UserQuery '${String(lite.id)}' not found`);
        return found;
    }

    /** Signum's `UserQueryLogic.RegisterUserTypeCondition` — this query belongs to the current USER. */
    export function registerUserTypeCondition(typeCondition: TypeConditionSymbol): void {
        UserAssetOwnerAuth.registerUserTypeCondition(typeCondition, UserQueryEntity);
        registerPartsTypeCondition(typeCondition);
    }

    /** Signum's `UserQueryLogic.RegisterRoleTypeCondition` — global (no owner), or owned by one of the current
     *  user's roles. */
    export function registerRoleTypeCondition(typeCondition: TypeConditionSymbol): void {
        UserAssetOwnerAuth.registerRoleTypeCondition(typeCondition, UserQueryEntity);
        registerPartsTypeCondition(typeCondition);
    }

    /** Signum's `DashboardLogic.RegisterTypeConditionForPart` for this module's three parts (legacy mode only, see there). */
    function registerPartsTypeCondition(typeCondition: TypeConditionSymbol): void {
        DashboardLogic.registerTypeConditionForPart(typeCondition, ValueUserQueryListPartEntity);
        DashboardLogic.registerTypeConditionForPart(typeCondition, UserQueryPartEntity);
        DashboardLogic.registerTypeConditionForPart(typeCondition, BigValuePartEntity);
    }

    // Every lookup below serves from `userQueriesLazy`, whose factory runs in ExecutionMode.global — so the
    // row-level query filter never saw those reads, and each lookup applies the in-memory visibility filter
    // itself (Signum's `Schema.Current.GetInMemoryFilter<UserQueryEntity>(userInterface: false)`).

    // Signum's GetUserQueries(queryName, appendFilters=false): the global (entityType == null) user queries
    // registered against a query, that are not the "append filters" contextual-menu variant.
    export async function getUserQueriesForQuery(queryKey: string): Promise<Lite<UserQueryEntity>[]> {
        const all = await userQueriesLazy.value();
        const visible = await UserAssetOwnerAuth.filterVisible(
            all.filter(uq => uq.entityType == null && !uq.appendFilters && uq.query.key === queryKey));
        return visible.map(uq => uq.toLite() as Lite<UserQueryEntity>);
    }

    // Signum's GetUserQueries(queryName, appendFilters=true): the contextual-menu "use to filter current
    // grouping" variant (Signum's getGroupUserQueriesContextMenu).
    export async function getUserQueriesForQueryAppendFilters(queryKey: string): Promise<Lite<UserQueryEntity>[]> {
        const all = await userQueriesLazy.value();
        const visible = await UserAssetOwnerAuth.filterVisible(
            all.filter(uq => uq.entityType == null && uq.appendFilters && uq.query.key === queryKey));
        return visible.map(uq => uq.toLite() as Lite<UserQueryEntity>);
    }

    // Signum's GetUserQueries(Type entityType): the user queries scoped to (and offered as quick-links of)
    // a concrete entity type. altea matches by the TypeEntity's clean name (resolved to its id).
    export async function getUserQueriesForEntityType(typeCleanName: string): Promise<Lite<UserQueryEntity>[]> {
        // The TypeEntity id comes from TypeLogic's warm type↔id caches, not from a
        // `table(TypeEntity).filter(t => t.cleanName == …)` read: this runs per request, and the row that
        // query returned is the very one the cache already holds.
        const typeId = (await TypeLogic.caches()).tryTypeToIdByName(typeCleanName);
        if (typeId == null)
            return [];

        const all = await userQueriesLazy.value();
        const visible = await UserAssetOwnerAuth.filterVisible(
            all.filter(uq => uq.entityType != null && String(uq.entityType.id) === String(typeId)));
        return visible.map(uq => uq.toLite() as Lite<UserQueryEntity>);
    }

    // Signum's RetrieveUserQuery — the full entity for a lite (the client fetches this to run/edit it). In
    // altea the generic Navigator.API.fetch already retrieves it; this stays as the cache-hit fast path.
    export async function retrieveUserQuery(id: string): Promise<UserQueryEntity | undefined> {
        const all = await userQueriesLazy.value();
        const cached = all.find(uq => String(uq.id) === String(id));
        if (cached == null)
            return undefined;
        if (!await UserAssetOwnerAuth.isVisible(cached))
            return undefined;

        // Signum wraps this in `using (ViewLogLogic.LogView(userQuery, "UserQuery"))`, which makes
        // Signum.UserQueries depend on Signum.ViewLog. altea reports through the CORE seam instead
        // (`ExecutionMode.onApiRetrieved`, added for @altea/altea-view-log), so this module stays
        // independent of an optional one and nothing happens when no observer is installed.
        const after = await ExecutionMode.apiRetrievedScope(cached.toLite(), "UserQuery");
        await after?.();
        return cached;
    }
}
