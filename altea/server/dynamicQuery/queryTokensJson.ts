// QueryToken → QueryTokenJson (data/dynamicQuery/queryTokensWire.ts): a token DESCRIBED for a client that
// cannot build tokens itself. Used by /api/query/queryTokens and by `executeQuery?includeTokens=true`.

import type { QueryToken, SubTokensOptions } from "../../data/dynamicQuery/tokens/queryToken";
import { CountToken } from "../../data/dynamicQuery/tokens/countToken";
import { CollectionNestedToken } from "../../data/dynamicQuery/tokens/collectionNestedToken";
import { tokenUsableIn } from "../../data/dynamicQuery/tokenUsage";
import type { QueryTokenJson, QueryTokenKindJson } from "../../data/dynamicQuery/queryTokensWire";
import { typeReferenceToJson } from "../typeInfos";

export interface QueryTokenJsonOptions {
    /** The options the token's sub-tokens are listed with. */
    options: SubTokensOptions;
    /** Nest an auto-expanded token's own sub-tokens. False for a result's column tokens. */
    autoExpand: boolean;
}

/** One token, and — when it auto-expands and `autoExpand` is on — its sub-tokens, nested. */
export function queryTokenToJson(token: QueryToken, opts: QueryTokenJsonOptions): QueryTokenJson {
    const out: QueryTokenJson = {
        key: token.key,
        fullKey: token.fullKey(),
        niceName: token.niceName(),
        toStr: token.toString(),
        type: typeReferenceToJson(token.type),
        usableIn: tokenUsableIn(token),
    };
    if (token.filterType != null) out.filterType = token.filterType;
    const kind = tokenKind(token);
    if (kind != null) out.tokenKind = kind;
    if (token.isGroupable) out.isGroupable = true;
    if (token.format != null) out.format = token.format;
    if (token.unit != null) out.unit = token.unit;
    const pr = token.getPropertyRoute();
    if (pr != null) out.propertyRoute = pr.toString();

    if (opts.autoExpand && token.autoExpand) {
        out.autoExpand = true;
        out.subTokens = nestedSubTokens(token, opts);
    }
    return out;
}

/**
 * The sub-tokens of a token the client ASKED for (the root, or the `token` of the request): all of them,
 * as the browser's dropdown shows them once you drill into a token — each auto-expanded one nested.
 */
export function requestedSubTokensToJson(token: QueryToken, opts: QueryTokenJsonOptions): QueryTokenJson[] {
    const subs = token.subTokens(opts.options);
    return subs
        .filter(t => !isMirrorOfElement(t) || !subs.some(s => s.isElement() && s.key === "Element"))
        .filter(t => !(t instanceof CollectionNestedToken))
        .map(t => withAlsoAccepts(queryTokenToJson(t, opts), t, subs));
}

/**
 * The sub-tokens of an AUTO-expanded token: what the browser shows inline, plus the collection `Count`.
 * The tokens it hides there (`hideInAutoExpand`) are left out, except that an `Element` names the
 * siblings that share its sub-tokens in `alsoAccepts`, so a client can still use `Details.Any.Quantity`.
 */
function nestedSubTokens(token: QueryToken, opts: QueryTokenJsonOptions): QueryTokenJson[] {
    const subs = token.subTokens(opts.options);
    return subs
        .filter(t => !t.hideInAutoExpand)
        .map(t => withAlsoAccepts(queryTokenToJson(t, opts), t, subs));
}

function withAlsoAccepts(json: QueryTokenJson, token: QueryToken, siblings: readonly QueryToken[]): QueryTokenJson {
    if (token.isElement() && token.key === "Element") {
        const also = siblings.filter(isMirrorOfElement).map(s => s.key);
        if (also.length > 0) json.alsoAccepts = also;
    }
    return json;
}

/** Any / All / NotAny / NotAll / Element2 / Element3 (the same sub-tokens as Element) and the ToArray leaves. */
function isMirrorOfElement(t: QueryToken): boolean {
    return t.isAnyOrAll() || t.isToArray() || (t.isElement() && t.key !== "Element");
}

function tokenKind(t: QueryToken): QueryTokenKindJson | undefined {
    if (t.isAggregate()) return "Aggregate";
    if (t.isElement()) return "Element";
    if (t.isAnyOrAll()) return "AnyOrAll";
    if (t.isToArray()) return "ToArray";
    if (t instanceof CountToken) return "Count";
    if (t instanceof CollectionNestedToken) return "Nested";
    // The rest are families whose predicate is true for every token under the first one: name the first.
    const p = t.parent;
    if (t.hasOperation() && !(p?.hasOperation() ?? false)) return "Operation";
    if (t.hasManual() && !(p?.hasManual() ?? false)) return "Manual";
    if (t.hasSnippet() && !(p?.hasSnippet() ?? false)) return "Snippet";
    if (t.hasTimeSeries() && !(p?.hasTimeSeries() ?? false)) return "TimeSeries";
    return undefined;
}
