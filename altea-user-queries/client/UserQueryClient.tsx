import * as React from "react";
import { ClientBuilder } from "@altea/altea/client/ClientBuilder";
import { Navigator } from "@altea/altea/client/Navigator";
import { Finder } from "@altea/altea/client/Finder";
import * as AppContext from "@altea/altea/client/AppContext";
import { ajaxGet } from "@altea/altea/client/Services";
import { ImportComponent } from "@altea/altea/client/ImportComponent";
import { QuickLinkClient, QuickLinkAction } from "@altea/altea/client/QuickLinkClient";
import type {
    FindOptions, FindOptionsParsed, ColumnOption, OrderOption,
} from "@altea/altea/client/FindOptions";
import { SubTokensOptions } from "@altea/altea/client/QueryToken";
import type { Pagination, SystemTime } from "@altea/altea/data/dynamicQuery/queryRequest";
import type { Entity } from "@altea/altea/data/entity";
import { Lite } from "@altea/altea/data/lite";
import type { QueryEntity } from "@altea/altea/data/queryEntity";
import { Enum } from "@altea/altea/data/enum";
import {
    RefreshMode, ColumnOptionsMode, PaginationMode, OrderType, CombineRows,
    SystemTimeMode, SystemTimeJoinMode, TimeSeriesUnit,
} from "@altea/altea/data/dynamicQueries";
import { UserQueryEntity, UserQueryLite, UserQueryPermission } from "../data/UserQuery";
import { AuthClient } from "@altea/altea-auth/client/AuthClient";
import { UserAssetClient } from "@altea/altea-user-assets/client/UserAssetClient";
import { SearchControlLoaded } from "@altea/altea/client/SearchControl/SearchControlLoaded";
import UserQueryMenu from "./UserQueryMenu";
import { UserQueryDashboardClient } from "./Dashboard/UserQueryDashboardClient";
import { ToolbarClient } from "@altea/altea-toolbar/client/ToolbarClient";
import { OmniboxClient } from "@altea/altea-omnibox/client/OmniboxClient";
import UserQueryOmniboxProvider from "./UserQueryOmniboxProvider";
import UserQueryToolbarConfig from "./UserQueryToolbarConfig";

// Port of Signum's Signum.UserQueries/UserQueryClient.tsx. Registers the UserQuery entity view, the
// /userQuery page, and the quick-links to run a saved query. altea divergences:
//  - The filters go through UserAssetClient.parseFilters as in Signum, but that resolves tokens + values on
//    the CLIENT rather than on a server round-trip.
//  - The custom-lite carries the display fields directly (UserQueryLite), so the menu/quick-links read
//    `(uq as UserQueryLite).hideQuickLink`, not Signum's `uq.model`.
//  - ContextualItems / CustomDrilldown wiring is deferred (missing modules); the Dashboard parts
//    and the Toolbar config ARE registered (see UserQueryDashboardClient / UserQueryToolbarConfig).

export namespace UserQueryClient {

    export function start(cb: ClientBuilder): void {
        // Shared user-asset infrastructure: the import route + the "Export to XML" quick-link on UserQuery.
        UserAssetClient.start(cb.routes);
        UserAssetClient.registerExportAssertLink(UserQueryEntity);

        // The saved-query page: runs the UserQuery in a full SearchControl.
        cb.routes.push({
            path: "/userQuery/:userQueryId/:entity?",
            element: <ImportComponent onImport={() => import("./Templates/UserQueryPage")} />,
        });

        // The UserQuery editor (Never creable directly — created from a SearchControl via the menu).
        cb.configure(UserQueryEntity)
            // Created from a search's menu, never with a "Create" button (Signum's isCreable: "Never").
            .withView(() => import("./Templates/UserQuery"), { isCreable: "Never" })
            // Signum's UserQueryLogic WithQuery projection.
            .withQuerySettings(token => ({
                defaultColumns: [token(q(a => a.id)), token(q(a => a.displayName)), token(q(a => a.query)), token(q(a => a.entityType)), token(q(a => a.owner))],
            }));

        // Global quick-link: on any entity, offer the user queries scoped to that entity type — each opens
        // the saved query filtered by the current entity (Signum's registerGlobalQuickLink). Only for a user with
        // ViewUserQuery, as Signum registers it: the /forEntityType route refuses everyone else, and that refusal
        // reached the user as an error modal on every entity they opened. Checked per call rather than at start,
        // because the modules start before anyone is logged in.
        QuickLinkClient.registerGlobalQuickLink(entityType => !AuthClient.isPermissionAuthorized(UserQueryPermission.ViewUserQuery) ? Promise.resolve([]) :
            API.forEntityType(entityType).then(uqs => uqs.map(uq =>
                new QuickLinkAction(uq.key(), () => uq.toString(), async ctx => {
                    const uqe = await Navigator.API.fetch(uq);
                    const url = await getUserQueryUrl(uqe, ctx.lite);
                    window.open(AppContext.toAbsoluteUrl(url));
                }, {
                    icon: "rectangle-list", iconColor: "dodgerblue", color: "info",
                    onlyForToken: (uq as UserQueryLite).hideQuickLink,
                }),
            )));

        // Preview quick-link on a UserQuery itself (Signum's "preview").
        cb.configure(UserQueryEntity)
            .withQuickLink(new QuickLinkAction(
                "preview", () => "Preview", async ctx => {
                    const uq = await Navigator.API.fetch(ctx.lite as Lite<UserQueryEntity>);
                    if (uq == null)
                        return;
                    if (uq.entityType == null) {
                        const url = await getUserQueryUrl(uq);
                        window.open(AppContext.toAbsoluteUrl(url));
                    }
                    // else: scoping to a chosen entity needs Finder.find (a stub in altea) — deferred.
                },
                { icon: "eye", iconColor: "blue", color: "info" },
            ));

        // The three UserQuery DASHBOARD parts (Signum registered their views + renderers inline here; altea
        // keeps them in one module so the @altea/altea-dashboard dependency is visible in a single place).
        UserQueryDashboardClient.start(cb);

        // The toolbar config for an element pointing at a UserQuery (Signum registered it from here too).
        // Registering into the toolbar's config registry is INERT when the toolbar module is not started.
        ToolbarClient.registerConfig(new UserQueryToolbarConfig());
        // The 'saved query' omnibox suggestion — likewise inert when the omnibox module is not started.
        OmniboxClient.registerProvider(new UserQueryOmniboxProvider());

        // The UserQuery menu in the SearchControl toolbar (Signum's ButtonBarQuery.onButtonBarElements).
        Finder.ButtonBarQuery.onButtonBarElements().push(ctx => {
            const isHidden = !ctx.searchControl.props.showBarExtension ||
                !AuthClient.isPermissionAuthorized(UserQueryPermission.ViewUserQuery) ||
                !(ctx.searchControl.props.showBarExtensionOption?.showUserQuery ?? ctx.searchControl.props.largeToolbarButtons);
            return { button: <UserQueryMenu searchControl={ctx.searchControl} isHidden={isHidden} /> };
        });
    }

    // Signum's getUserQueryUrl: the SearchControl URL that runs this UserQuery (optionally over an entity).
    export async function getUserQueryUrl(uq: UserQueryEntity, entity?: Lite<Entity>): Promise<string> {
        if (Enum.toName(RefreshMode, uq.refreshMode) === "Manual")
            return userQueryUrl(uq.toLite(), entity);

        const fo = await Converter.toFindOptions(uq, entity);
        return Finder.findOptionsPath(fo, { userQuery: uq.toLite().key(), entity: entity ? entity.key() : undefined });
    }

    export function userQueryUrl(uq: Lite<UserQueryEntity>, entity?: Lite<Entity>): string {
        return entity ? `/userQuery/${uq.id}/${entity.key()}` : `/userQuery/${uq.id}`;
    }

    // ---- Converter (Signum's UserQueryClient.Converter) --------------------------------------------

    export namespace Converter {

        // Build the FindOptions that runs a UserQuery. altea resolves tokens + coerces values client-side,
        // so we hand string tokens + recovered values straight to the SearchControl.
        export async function toFindOptions(uq: UserQueryEntity, entity: Lite<Entity> | undefined): Promise<FindOptions> {
            const fo: FindOptions = { queryName: uq.query.key, groupResults: uq.groupResults };

            // Enum fields are stored as int-FK ordinals (see UserQuery.ts / dynamicQueries); FindOptions
            // wants the member-name string, so normalise every enum read with Enum.toName. Temporal dates
            // cross the wire as their ISO string.
            // Signum's UserAssetClient.API.parseFilters, with `entity` as what "[CurrentEntity]" means.
            const canAggregate = uq.groupResults ? SubTokensOptions.CanAggregate : 0;
            const canTimeSeries = uq.systemTime != null && Enum.toName(SystemTimeMode, uq.systemTime.mode) === "TimeSeries" ? SubTokensOptions.CanTimeSeries : 0;
            const filters = await UserAssetClient.parseFilters(await Finder.getQueryRoot(uq.query.key), uq.filters ?? [],
                SubTokensOptions.CanAnyAll | SubTokensOptions.CanElement | canAggregate | canTimeSeries, { entity });
            fo.filterOptions = Finder.toFilterOptions(filters);
            fo.includeDefaultFilters = uq.includeDefaultFilters ?? undefined;
            fo.columnOptionsMode = Enum.toName(ColumnOptionsMode, uq.columnsMode);
            fo.columnOptions = (uq.columns ?? []).map(c => ({
                token: c.token.tokenString,
                displayName: c.displayName ?? undefined,
                summaryToken: c.summaryToken?.tokenString,
                hiddenColumn: c.hiddenColumn,
                combineRows: c.combineRows == null ? undefined : Enum.toName(CombineRows, c.combineRows),
            }) as ColumnOption);
            fo.orderOptions = (uq.orders ?? []).map(o => ({
                token: o.token.tokenString,
                orderType: Enum.toName(OrderType, o.orderType),
            }) as OrderOption);

            const paginationMode = uq.paginationMode == null ? undefined : Enum.toName(PaginationMode, uq.paginationMode);
            fo.pagination = paginationMode == null ? undefined : {
                mode: paginationMode,
                currentPage: paginationMode === "Paginate" ? 1 : undefined,
                elementsPerPage: paginationMode === "All" ? undefined : (uq.elementsPerPage ?? undefined),
            } as Pagination;

            fo.systemTime = uq.systemTime == null ? undefined : {
                mode: Enum.toName(SystemTimeMode, uq.systemTime.mode),
                startDate: uq.systemTime.startDate ?? undefined,
                endDate: uq.systemTime.endDate ?? undefined,
                joinMode: uq.systemTime.joinMode == null ? undefined : Enum.toName(SystemTimeJoinMode, uq.systemTime.joinMode),
                timeSeriesStep: uq.systemTime.timeSeriesStep ?? undefined,
                timeSeriesUnit: uq.systemTime.timeSeriesUnit == null ? undefined : Enum.toName(TimeSeriesUnit, uq.systemTime.timeSeriesUnit),
                timeSeriesMaxRowsPerStep: uq.systemTime.timeSeriesMaxRowsPerStep ?? undefined,
                splitQueries: uq.systemTime.splitQueries ?? undefined,
            } as SystemTime;

            return fo;
        }

        // Signum's applyUserQuery: overlay a UserQuery onto a live SearchControl's parsed FindOptions.
        export function applyUserQuery(
            fop: FindOptionsParsed, uq: UserQueryEntity, entity: Lite<Entity> | undefined, defaultIncludeDefaultFilters: boolean,
        ): Promise<FindOptionsParsed> {
            return toFindOptions(uq, entity)
                .then(fo => Finder.getQueryRoot(fo.queryName)
                    .then(qt => Finder.parseFindOptions(fo, qt, uq.includeDefaultFilters == null ? defaultIncludeDefaultFilters : uq.includeDefaultFilters)))
                .then(fop2 => {
                    if (!uq.appendFilters)
                        fop.filterOptions = fop.filterOptions.filter(a => a.frozen);
                    fop.filterOptions.push(...fop2.filterOptions);
                    fop.groupResults = fop2.groupResults;
                    fop.orderOptions = fop2.orderOptions;
                    fop.columnOptions = fop2.columnOptions;
                    fop.pagination = fop2.pagination;
                    fop.systemTime = fop2.systemTime;
                    return fop;
                });
        }
    }

    // ---- API (Signum's UserQueryClient.API) --------------------------------------------------------

    export namespace API {
        export function forEntityType(type: string): Promise<Lite<UserQueryEntity>[]> {
            return ajaxGet({ url: "/api/userQueries/forEntityType/" + type });
        }
        export function forQuery(queryKey: string): Promise<Lite<UserQueryEntity>[]> {
            return ajaxGet({ url: "/api/userQueries/forQuery/" + queryKey });
        }
        export function forQueryAppendFilters(queryKey: string): Promise<Lite<UserQueryEntity>[]> {
            return ajaxGet({ url: "/api/userQueries/forQueryAppendFilters/" + queryKey });
        }
        // The QueryEntity for a key — used to build a new UserQuery's `query` FK (Signum read it from cache).
        export function queryEntity(queryKey: string): Promise<QueryEntity> {
            return ajaxGet({ url: "/api/userQueries/queryEntity/" + queryKey });
        }
    }
}

// Signum's SearchControlLoaded module augmentation: the toolbar's "show user query" opt-in flag, plus
// `getCurrentUserQuery` — "which saved query is this search control currently showing?", which other
// modules read to decorate it (@altea/altea-tour hangs the tour button off a user query with it).
//
// altea divergence: Signum keeps the answer in a dedicated field the menu writes. Here it is DERIVED from
// `extraUrlParams.userQuery`, which UserQueryMenu already maintains (it is what puts the user query in the
// page URL), so there is one source of truth and it survives a page reload.
declare module "@altea/altea/client/SearchControl/SearchControlLoaded" {
    interface ShowBarExtensionOption {
        showUserQuery?: boolean;
    }
    interface SearchControlLoaded {
        getCurrentUserQuery(): Lite<UserQueryEntity> | undefined;
    }
}

SearchControlLoaded.prototype.getCurrentUserQuery = function (this: SearchControlLoaded): Lite<UserQueryEntity> | undefined {
    const key = this.extraUrlParams["userQuery"];
    if (key == null || key === "")
        return undefined;
    try {
        return Lite.parse(key) as Lite<UserQueryEntity>;
    } catch {
        return undefined; // a stale / hand-edited url param
    }
};
