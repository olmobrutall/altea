import { ajaxGet } from "@altea/altea/client/Services";
import type { ClientBuilder } from "@altea/altea/client/ClientBuilder";
import { RestApiKeyEntity } from "../data/Rest";

// The key's editor. Signum's boot-time authenticator, which logged the browser in from a `?apiKey=` in the
// address bar, is gone: altea accepts a key only in the X-ApiKey header (see port/Rest.md).
//
// Port of Signum.Rest's RestApiKeyClient.tsx — see port/Rest.md.
export namespace RestApiKeyClient {

    export function start(cb: ClientBuilder): void {
        cb.configure(RestApiKeyEntity)
            .withView(() => import("./Templates/RestApiKey"))
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(a => a.id)),
                    token(q(a => a.user)),
                    token(q(a => a.apiKey)),
                ],
            }));
    }

    export namespace API {

        export function generateRestApiKey(): Promise<string> {
            return ajaxGet({ url: "/api/restApiKey/generate" });
        }

        export function getCurrentRestApiKey(): Promise<string | null> {
            return ajaxGet({ url: "/api/restApiKey/current" });
        }
    }
}
