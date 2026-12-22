import * as React from "react";
import { ajaxGet, ajaxPost } from "@altea/altea/client/Services";
import type { ClientBuilder } from "@altea/altea/client/ClientBuilder";
import { ImportComponent } from "@altea/altea/client/ImportComponent";
import type { FileTypeSymbol } from "@altea/altea-files/data/Files";
import type { ProcessEntity } from "@altea/altea-processes/data/Processes";
import { AuthClient } from "@altea/altea-auth/client/AuthClient";
import { registerSpecialAction } from "@altea/altea/client/OmniboxSpecialAction";
import {
    PrintLineEntity, PrintLineOperation, PrintPackageEntity, PrintPermission, type PrintStat,
} from "../data/Printing";

// The two entity settings, the panel route, and the omnibox entry that reaches it.
//
// `isPermissionAuthorized` lives on @altea/altea-auth's client — the framework has no permission gate of
// its own; the flag rides on the permission container's metadata entry.
export namespace PrintClient {

    export function start(cb: ClientBuilder): void {
        cb.routes.push({ path: "/printing/view", element: <ImportComponent onImport={() => import("./PrintPanelPage")} /> });

        cb.configure(PrintLineEntity)
            .withView(() => import("./Templates/PrintLine"))
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(l => l.creationDate)),
                    token(q(l => l.file)),
                    token(q(l => l.state)),
                    token(q(l => l.package)),
                    token(q(l => l.printedOn)),
                    token(q(l => l.referred)),
                ],
            }))
            // A test line is saved once, then it is an ordinary queued line.
            .withEntityOperation(PrintLineOperation.SaveTest, { hideOnCanExecute: true });

        cb.configure(PrintPackageEntity)
            .withView(() => import("./Templates/PrintPackage"))
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(p => p.id)),
                    token(q(p => p.name)),
                ],
            }));

        registerSpecialAction({
            key: "PrintPanel",
            allowed: () => AuthClient.isPermissionAuthorized(PrintPermission.ViewPrintPanel),
            onClick: () => Promise.resolve("/printing/view"),
        });
    }

    export namespace API {
        export function getStats(): Promise<PrintStat[]> {
            return ajaxGet({ url: "/api/printing/stats" });
        }

        export function createPrintProcess(fileType: FileTypeSymbol | null): Promise<ProcessEntity | null> {
            return ajaxPost({ url: "/api/printing/createProcess" }, fileType);
        }
    }
}
