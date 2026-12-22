import { Dic } from "@altea/altea/data/globals";
import { cleanTypeName } from "@altea/altea/data/registration";
import { ajaxGet } from "@altea/altea/client/Services";
import type { ClientBuilder } from "@altea/altea/client/ClientBuilder";
import { Finder } from "@altea/altea/client/Finder";
import type { Entity } from "@altea/altea/data/entity";
import * as AppContext from "@altea/altea/client/AppContext";

// altea-toolbar's slice of the per-user client state — see the note on Navigator's entitySettings.
declare module "@altea/altea/client/AppContext" {
    interface IClientState {
        toolbarConfigs?: { [type: string]: any[] };
    }
}
import type { Lite } from "@altea/altea/data/lite";
import { UserAssetClient } from "@altea/altea-user-assets/client/UserAssetClient";
import {
    ToolbarEntity, ToolbarMenuEntity, ToolbarSwitcherEntity, ToolbarEntity_Element, ToolbarMenuEntity_Element,
    ToolbarSwitcherEntity_Option, type ToolbarLocationKeys,
} from "../data/Toolbar";
import type { ToolbarResponse } from "../data/ToolbarResponse";
import QueryToolbarConfig from "./QueryToolbarConfig";
import type { ToolbarConfig } from "./ToolbarConfig";

// Port of Signum.Toolbar's ToolbarClient.tsx — see port/Toolbar.md.
//
// The entity views, the per-content CONFIG REGISTRY the renderers dispatch through, and the two API calls.
// The registry is keyed by the content type's CLEAN NAME ("Query", "UserQuery", …), which is what a Lite's
// `entityType` resolves to and what the ToolbarResponse carries — the same keying the dashboard part
// registries use.

export namespace ToolbarClient {

    export function start(cb: ClientBuilder): void {

        // Shared user-asset infrastructure: the import route + the "Export to XML" quick-link.
        UserAssetClient.start(cb.routes);
        UserAssetClient.registerExportAssertLink(ToolbarEntity);
        UserAssetClient.registerExportAssertLink(ToolbarMenuEntity);
        UserAssetClient.registerExportAssertLink(ToolbarSwitcherEntity);

        cb.configure(ToolbarEntity).withView(() => import("./Templates/Toolbar"));
        cb.configure(ToolbarMenuEntity).withView(() => import("./Templates/ToolbarMenu"));
        cb.configure(ToolbarEntity_Element).withView(() => import("./Templates/ToolbarElement"));
        cb.configure(ToolbarMenuEntity_Element).withView(() => import("./Templates/ToolbarElement"));
        cb.configure(ToolbarSwitcherEntity).withView(() => import("./Templates/ToolbarSwitcher"));
        cb.configure(ToolbarSwitcherEntity_Option).withView(() => import("./Templates/ToolbarSwitcherOption"));

        registerConfig(new QueryToolbarConfig());

        cb.configure(ToolbarEntity).withQuerySettings(token => ({
            // Signum's ToolbarLogic WithQuery projection.
            defaultColumns: [token(q(a => a.id)), token(q(a => a.name)), token(q(a => a.owner)), token(q(a => a.priority))],
            defaultOrders: [{ token: token(q(a => a.priority)), orderType: "Descending" }],
        }));
    }

    export function cleanConfigs(): void {
        AppContext.clientState.toolbarConfigs = undefined;
    }

    /**
     * Clean type name → the configs registered for it. In `AppContext.clientState`
     * rather than a module-level dictionary (see the note on Navigator's entitySettings): the values are
     * ARRAYS that `registerConfig` pushes onto from each module's `start()`, so a host that re-runs its
     * registration bundle would otherwise leave every toolbar content type registered twice — and
     * `getConfig` uses `singleOrNull`, so the second registration makes it throw rather than misrender.
     */
    export function configs(): { [type: string]: ToolbarConfig<any>[] } {
        return AppContext.clientState.toolbarConfigs ??= {};
    }

    export function registerConfig<T extends Entity>(config: ToolbarConfig<T>): void {
        const cs = configs();
        (cs[cleanTypeName(config.type)] ??= []).push(config);
    }

    export function getConfig(res: ToolbarResponse<any>): ToolbarConfig<any> | null {
        if (res.content == null)
            return null;

        return configs()[cleanTypeName(res.content.entityType)]?.filter(c => c.isApplicableTo(res)).singleOrNull();
    }

    /**
     * Per-EntityType filter for entity-scoped toolbar menus (menus with EntityType set).
     * Returns the set of toolbar-element Guid strings that should be hidden for the given entity,
     * or `null` to apply no filtering. Called when the user picks an entity in
     * `ToolbarMenuItemsEntityType`; elements whose `guid` is in the returned set are dropped.
     */
    export type EntityElementFilter = (entity: Lite<Entity>) => Promise<Set<string> | null> | Set<string> | null;

    export const entityElementFilters: { [entityType: string]: EntityElementFilter } = {};

    export function registerEntityElementFilter(entityType: string, filter: EntityElementFilter): void {
        entityElementFilters[entityType] = filter;
    }

    export namespace API {
        export function getCurrentToolbar(location: ToolbarLocationKeys): Promise<ToolbarResponse<any> | null> {
            return ajaxGet({ url: `/api/toolbar/current/${location}` });
        }

        export function getToolbarMenu(menu: Lite<ToolbarMenuEntity>): Promise<ToolbarResponse<any> | null> {
            return ajaxGet({ url: `/api/toolbarMenu/${menu.id}` });
        }
    }
}
