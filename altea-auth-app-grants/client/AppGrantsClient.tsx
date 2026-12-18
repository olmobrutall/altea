import * as React from "react";
import type { RouteObject } from "react-router";
import { ImportComponent } from "@altea/altea/client/ImportComponent";
import { ajaxGet, ajaxPost } from "@altea/altea/client/Services";
import type { ClientBuilder } from "@altea/altea/client/ClientBuilder";
import type { Lite } from "@altea/altea/data/lite";
import { AppEntity, AppOperation, GrantEntity, GrantOperation } from "../data/AppGrants";
import type { AuthorizeInfo } from "../data/AppGrantsDtos";

// Port of Signum.Authorization.AppGrants' AppGrantsClient.tsx — see port/AppGrants.md.

export namespace AppGrantsClient {

    /** The consent page is reached by a redirect from /api/connect/authorize; it signs the user in itself. */
    export function startPublic(routes: RouteObject[]): void {
        routes.push({ path: "/appGrants/authorize", element: <ImportComponent onImport={() => import("./AuthorizePage")} /> });
    }

    export function start(cb: ClientBuilder): void {
        cb.configure(AppEntity)
            .withView(() => import("./Templates/App"))
            .withEntityOperation(AppOperation.Suspend, { hideOnCanExecute: true })
            .withEntityOperation(AppOperation.Reactivate, { hideOnCanExecute: true })
            .withQuerySettings(token => ({
                defaultColumns: [token(a => a.id), token(a => a.name), token(a => a.clientId), token(a => a.state)],
            }));

        cb.configure(GrantEntity)
            .withView(() => import("./Templates/Grant"))
            .withEntityOperation(GrantOperation.Revoke, { hideOnCanExecute: true, color: "danger" })
            .withEntityOperation(GrantOperation.Delete, { hideOnCanExecute: true })
            .withQuerySettings(token => ({
                defaultColumns: [token(g => g.id), token(g => g.app), token(g => g.user), token(g => g.state), token(g => g.creationDate), token(g => g.lastLogin)],
            }));
    }

    export namespace API {
        export function authorizeInfo(clientId: string, redirectUri: string, resource?: string): Promise<AuthorizeInfo> {
            return ajaxGet({
                url: "/api/appGrants/authorizeInfo?client_id=" + encodeURIComponent(clientId) + "&redirect_uri=" + encodeURIComponent(redirectUri)
                    + (resource != undefined ? "&resource=" + encodeURIComponent(resource) : ""),
            });
        }

        export function generateSecret(app: Lite<AppEntity>, description: string | null): Promise<string> {
            return ajaxPost({ url: "/api/appGrants/app/" + app.id + "/generateSecret" }, description);
        }
    }
}
