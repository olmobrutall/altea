// The wire shape of POST /api/query/queryTokens/:queryKey and of `executeQuery?includeTokens=true`: query
// tokens DESCRIBED for a client that cannot build them itself (altea-cli). The browser builds its token tree
// from the compiled classes and never reads this. Plain JSON, no entities.
//
// Distinct from `ServerTokenJson` (tokenSerializer), which encodes a server-only token so that the browser
// can REBUILD it. This one describes any token for READING, and is never turned back into a token.

import type { TypeReferenceJson } from "../typeInfos";
import type { FilterTypeKeys } from "./queryUtils";
import type { TokenUse } from "./tokenUsage";

export interface QueryTokensRequest {
    /** The token whose sub-tokens are wanted; absent or null for the query's root. */
    token?: string | null;
    /** Defaults to every `SubTokensOptions` flag. */
    options?: number;
    /** Defaults to true: an auto-expanded token carries its own sub-tokens, nested. */
    autoExpand?: boolean;
}

export interface QueryTokensJson {
    queryKey: string;
    niceName: string;
    /** For the root only: the query's default display columns. */
    columns?: QueryTokenJson[];
    subTokens: QueryTokenJson[];
}

/** What kind of token this is, when it is not a plain member or expression. */
export type QueryTokenKindJson =
    | "Aggregate" | "Element" | "AnyOrAll" | "ToArray" | "Count" | "Nested" | "Operation" | "Manual" | "Snippet" | "TimeSeries";

export interface QueryTokenJson {
    key: string;
    fullKey: string;
    niceName: string;
    toStr: string;
    type: TypeReferenceJson;
    filterType?: FilterTypeKeys;
    tokenKind?: QueryTokenKindJson;
    isGroupable?: true;
    format?: string;
    unit?: string;
    /** `(Order).Customer.Name`; that member's field hints are in /api/reflection/typeInfos. */
    propertyRoute?: string;
    /** Where an ungrouped request may use it. Aggregates appear only once results are grouped. */
    usableIn: TokenUse[];
    autoExpand?: true;
    /**
     * On an `Element` token: its siblings that are NOT listed — the ones with the same sub-tokens as it
     * (Any, All, NotAny, NotAll, Element2, Element3) and the ToArray ones — by key.
     */
    alsoAccepts?: string[];
    /** Present exactly when `autoExpand` is: the token's own sub-tokens, nested. */
    subTokens?: QueryTokenJson[];
}
