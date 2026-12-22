import * as React from "react";
import type { ClientBuilder } from "@altea/altea/client/ClientBuilder";
import { ajaxGet, ajaxPost, ajaxGetRaw } from "@altea/altea/client/Services";
import { ImportComponent } from "@altea/altea/client/ImportComponent";
import { AuthClient } from "@altea/altea-auth/client/AuthClient";
import { registerSpecialAction } from "@altea/altea/client/OmniboxSpecialAction";
import { TranslationPermission, TranslationReplacementEntity } from "../data/Translation";
import type { TranslationFileStatus, FolderSyncStats, PackageResult } from "../data/TranslationDtos";

// Port of Signum.Translation's TranslationClient.tsx — the CODE half's client registration: the four
// pages and the calls behind them.
//
// altea divergences:
//  - **"assembly" is "package" throughout** (see server/LocalizedPackage), and the sync's second level is
//    the declaring FOLDER, not a C# namespace.
//  - `isPermissionAuthorized` lives in altea-auth (see CLAUDE.md), and is read inside the callback so it
//    follows `onCurrentUserChanged`.
//  - `ChangeLogClient.registerChangeLogModule` has no counterpart (altea has no change-log module).
export namespace TranslationClient {

    export function start(cb: ClientBuilder): void {

        registerSpecialAction({
            key: "TranslateCode",
            allowed: () => AuthClient.isPermissionAuthorized(TranslationPermission.TranslateCode),
            onClick: () => Promise.resolve("/translation/status"),
        });

        // The replacement table itself is an ordinary entity — its editor is the default view.
        cb.configure(TranslationReplacementEntity)
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(a => a.id)),
                    token(q(a => a.cultureInfo)),
                    token(q(a => a.wrongTranslation)),
                    token(q(a => a.rightTranslation)),
                ],
            }));

        cb.routes.push(
            { path: "/translation/status", element: <ImportComponent onImport={() => import("./Code/TranslationCodeStatus")} /> },
            { path: "/translation/view/:package/:culture?", element: <ImportComponent onImport={() => import("./Code/TranslationCodeView")} /> },
            { path: "/translation/syncFolders/:package/:culture", element: <ImportComponent onImport={() => import("./Code/TranslationCodeSyncFolders")} /> },
            { path: "/translation/sync/:package/:culture/:folder?", element: <ImportComponent onImport={() => import("./Code/TranslationCodeSync")} /> },
        );
    }

    export namespace API {
        export function status(): Promise<TranslationFileStatus[]> {
            return ajaxGet({ url: "/api/translation/state" });
        }

        export function retrieve(packageName: string, culture: string, filter: string): Promise<PackageResult> {
            return ajaxGet({ url: `/api/translation/retrieve?${query({ package: packageName, culture, filter })}` });
        }

        export function download(packageName: string, culture: string): Promise<Response> {
            return ajaxGetRaw({ url: `/api/translation/download?${query({ package: packageName, culture })}` });
        }

        export function folderStatus(packageName: string, culture: string): Promise<FolderSyncStats[]> {
            return ajaxGet({ url: `/api/translation/syncStats?${query({ package: packageName, culture })}` });
        }

        export function sync(packageName: string, culture: string, folder?: string): Promise<PackageResult> {
            return ajaxPost({ url: `/api/translation/sync?${query({ package: packageName, culture, folder })}` }, undefined);
        }

        export function save(packageName: string, culture: string, result: PackageResult): Promise<void> {
            return ajaxPost({ url: `/api/translation/save?${query({ package: packageName, culture })}` }, result);
        }

        export function autoTranslate(packageName: string, culture: string): Promise<void> {
            return ajaxGet({ url: `/api/translation/autoTranslate?${query({ package: packageName, culture })}` });
        }

        export function autoTranslateAll(culture: string): Promise<void> {
            return ajaxGet({ url: `/api/translation/autoTranslateAll?${query({ culture })}` });
        }

        export function pluralize(culture: string, singular: string): Promise<string> {
            return ajaxPost({ url: `/api/translation/pluralize?${query({ culture })}` }, singular);
        }

        export function gender(culture: string, singular: string): Promise<string | null> {
            return ajaxPost({ url: `/api/translation/gender?${query({ culture })}` }, singular);
        }
    }

    function query(params: Record<string, string | undefined>): string {
        return Object.entries(params)
            .filter(([, v]) => v != undefined)
            .map(([k, v]) => `${k}=${encodeURIComponent(v!)}`)
            .join("&");
    }
}

// A package name contains "/" and "@", neither of which survives a path segment; the pages therefore
// carry it URL-ENCODED. (Signum's assembly names contain dots, which it swaps for dashes — the same
// problem, one level worse here.)
export function encodePackage(value: string): string {
    return encodeURIComponent(value);
}

export function decodePackage(value: string): string {
    return decodeURIComponent(value);
}
