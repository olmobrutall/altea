import type { Lite } from "@altea/altea/data/lite";
import type { OmniboxMatch, OmniboxResult } from "@altea/altea-omnibox/data/OmniboxResults";
import type { UserQueryEntity } from "./UserQuery";

// Signum's UserQueryOmniboxResult — the omnibox suggestion for a saved query, typed as 'its name'.
// Declared once, in the isomorphic DATA layer, so the server generator and the client provider cannot
// drift (Signum declares it twice: a C# class and a hand-written TS interface).
export interface UserQueryOmniboxResult extends OmniboxResult {
    toStr: string;
    toStrMatch: OmniboxMatch;
    userQuery: Lite<UserQueryEntity>;
}

export const UserQueryOmniboxResultTypeName = "UserQueryOmniboxResult";
