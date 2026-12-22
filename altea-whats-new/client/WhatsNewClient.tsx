import * as React from "react";
import { ajaxGet, ajaxPost } from "@altea/altea/client/Services";
import { ImportComponent } from "@altea/altea/client/ImportComponent";
import type { ClientBuilder } from "@altea/altea/client/ClientBuilder";
import { QuickLinkLink } from "@altea/altea/client/QuickLinkClient";
import type { Lite } from "@altea/altea/data/lite";
import * as AppContext from "@altea/altea/client/AppContext";

// altea-whats-new's slice of the per-user client state — see the note on Navigator's entitySettings.
declare module "@altea/altea/client/AppContext" {
    interface IClientState {
        whatsNewConfigs?: { [typeName: string]: any[] };
    }
}
import {
    WhatsNewEntity, WhatsNewLogEntity, WhatsNewMessage,
    type NumWhatsNews, type WhatsNewFull, type WhatsNewShort,
} from "../data/WhatsNew";

// The two pages, the entity view, the "Preview" quick link and the typed HTTP client.
//
// Port of Signum.WhatsNew's WhatsNewClient.tsx — see port/WhatsNew.md.
export namespace WhatsNewClient {

    export function start(cb: ClientBuilder): void {

        cb.routes.push(
            { path: "/news", element: <ImportComponent onImport={() => import("./Templates/AllNewsPage")} /> },
            { path: "/newspage/:newsId", element: <ImportComponent onImport={() => import("./Templates/NewsPage")} /> },
        );

        cb.configure(WhatsNewEntity)
            .withView(() => import("./Templates/WhatsNew"))
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(w => w.id)),
                    token(q(w => w.status)),
                    token(q(w => w.name)),
                    token(q(w => w.creationDate)),
                    token(q(w => w.related)),
                ],
            }));

        cb.configure(WhatsNewLogEntity)
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(l => l.id)),
                    token(q(l => l.readOn)),
                    token(q(l => l.user)),
                    token(q(l => l.whatsNew)),
                ],
            }));

        cb.configure(WhatsNewEntity)
            .withQuickLink(new QuickLinkLink("Preview",
                () => WhatsNewMessage.Preview.niceToString(),
                ctx => "/newspage/" + ctx.lite.id,
                { icon: "newspaper", iconColor: "purple" }));
    }

    export namespace API {
        export function myNews(): Promise<WhatsNewShort[]> {
            return ajaxGet({ url: "/api/whatsnew/myNews", avoidNotifyPendingRequests: true });
        }

        export function myNewsCount(): Promise<NumWhatsNews> {
            return ajaxGet({ url: "/api/whatsnew/myNewsCount", avoidNotifyPendingRequests: true });
        }

        export function getAllNews(): Promise<WhatsNewFull[]> {
            return ajaxGet({ url: "/api/whatsnew/all" });
        }

        export function newsPage(id: number | string): Promise<WhatsNewFull> {
            return ajaxGet({ url: "/api/whatsnew/" + id });
        }

        export function setNewsLogRead(lites: Lite<WhatsNewEntity>[]): Promise<void> {
            return ajaxPost({ url: "/api/whatsnew/setNewsLog" }, lites);
        }
    }

    export interface IconColor {
        icon: string | [string, string];
        iconColor: string;
    }

    /**
     * How a `Related` type of an app's own shows up in the type picker. The
     * four framework types (Type / Query / Operation / Permission) have hard-coded icons in the view; this is
     * how an app adds its own.
     */
    export abstract class WhatsNewConfig<T> {
        constructor(public readonly typeName: string) { }
        abstract getDefaultIcon(): IconColor;
    }

    // In `AppContext.clientState` rather than a module-level dictionary (see the note on Navigator's
    // entitySettings): the values are ARRAYS that `registerConfig` pushes onto from a module's `start()`.
    export function configs(): { [typeName: string]: WhatsNewConfig<unknown>[] } {
        return AppContext.clientState.whatsNewConfigs ??= {};
    }

    export function registerConfig(config: WhatsNewConfig<unknown>): void {
        const cs = configs();
        (cs[config.typeName] ??= []).push(config);
    }
}
