import type { Lite } from "@altea/altea/data/lite";
import type { AppEntity, GrantEntity } from "./AppGrants";

/** What the consent page shows: the App, and the current user's active Grant for it if any. */
export interface AuthorizeInfo {
    app: Lite<AppEntity>;
    description: string | null;
    skipConsent: boolean;
    grant: Lite<GrantEntity> | null;
    /** What the client asks access to, when it named a protected resource (an MCP server); otherwise the whole API. */
    resource: string | null;
}
