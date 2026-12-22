import { ajaxGet } from "@altea/altea/client/Services";
import type { ClientBuilder } from "@altea/altea/client/ClientBuilder";
import { OperationLogEntity } from "@altea/altea/data/operationLog";
import { AuthAdminClient } from "@altea/altea-auth/client/admin/AuthAdminClient";
import { OperationLogTypeCondition } from "../data/DiffLog";
import type { PreviousLog, NextLog } from "../data/DiffLogDtos";

// Registers the OperationLog view (which is what makes the diff tabs appear) and the two chain-walking
// calls.
//
// Port of Signum.DiffLog's DiffLogClient.tsx — see port/DiffLog.md.
export namespace DiffLogClient {

    export function start(cb: ClientBuilder): void {
        cb.configure(OperationLogEntity)
            .withView(() => import("./Templates/OperationLog"))
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(a => a.id)),
                    token(q(a => a.target)),
                    token(q(a => a.operation)),
                    token(q(a => a.user)),
                    token(q(a => a.start)),
                    token(q(a => a.end)),
                    token(q(a => a.exception)),
                ],
            }));

        // The token behind `OperationLogTypeCondition.FilteringByTarget` (DiffLogLogic registers the
        // condition itself). A role whose only way into the operation log is that condition sees nothing
        // until it filters by Target — telling it so is the whole point of the registration.
        AuthAdminClient.registerQueryAuditorToken(
            OperationLogEntity,
            OperationLogEntity.token(q(a => a.target)),
            OperationLogTypeCondition.FilteringByTarget);
    }

    export namespace API {
        export function getPreviousOperationLog(id: string | number): Promise<PreviousLog | null> {
            return ajaxGet({ url: "/api/diffLog/previous/" + id });
        }

        export function getNextOperationLog(id: string | number): Promise<NextLog> {
            return ajaxGet({ url: "/api/diffLog/next/" + id });
        }
    }
}
