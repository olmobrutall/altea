import { SubTokensOptions, type QueryToken } from "./tokens/queryToken";

// Where a query token may be USED. A filter, an order and a column each parse their tokens with their own
// SubTokensOptions (Signum's FindOptions parsing), so `Details.Any.Quantity` is a filter and only a
// filter, `Details.SeparatedByComma` a column and only a column. These masks were inlined in the client's
// Finder; they live here so the server can say the same thing about a token it describes
// (/api/query/queryTokens), and the two can never disagree.
//
// `CanAggregate` is not part of a mask: it is added only when the results are GROUPED, which is a
// property of the request, not of the token — see `withAggregates`.

export const FilterSubTokensOptions = SubTokensOptions.CanElement | SubTokensOptions.CanAnyAll;
export const OrderSubTokensOptions = SubTokensOptions.CanElement | SubTokensOptions.CanSnippet;
export const ColumnSubTokensOptions = SubTokensOptions.CanElement | SubTokensOptions.CanToArray | SubTokensOptions.CanSnippet;
/** Column tokens an UNGROUPED search adds: the `[Operations]` buttons and the manual (quick link) columns. */
export const ColumnUngroupedSubTokensOptions = SubTokensOptions.CanOperation | SubTokensOptions.CanManual;

/** The mask for a kind of use, as the browser parses it. */
export function subTokensOptionsFor(use: TokenUse, groupResults: boolean): SubTokensOptions {
    switch (use) {
        case "filter": return FilterSubTokensOptions | (groupResults ? SubTokensOptions.CanAggregate : 0);
        case "order": return OrderSubTokensOptions | (groupResults ? SubTokensOptions.CanAggregate : 0);
        case "column": return ColumnSubTokensOptions | (groupResults ? SubTokensOptions.CanAggregate : ColumnUngroupedSubTokensOptions);
    }
}

export type TokenUse = "filter" | "column" | "order";

/** Which sub-token family (if any) `options` disallows somewhere on the token's path — the reason, or null. */
export function tokenNotAllowedReason(t: QueryToken, options: SubTokensOptions): string | null {
    if ((options & SubTokensOptions.CanAggregate) == 0 && t.hasAggregate()) return "aggregates";
    if ((options & SubTokensOptions.CanAnyAll) == 0 && t.hasAnyOrAll()) return "Any/All";
    if ((options & SubTokensOptions.CanElement) == 0 && t.hasElement()) return "Element";
    if ((options & SubTokensOptions.CanOperation) == 0 && t.hasOperation()) return "Operation";
    if ((options & SubTokensOptions.CanToArray) == 0 && t.hasToArray()) return "ToArray";
    if ((options & SubTokensOptions.CanSnippet) == 0 && t.hasSnippet()) return "Snippet";
    if ((options & SubTokensOptions.CanManual) == 0 && t.hasManual()) return "Manual";
    if ((options & SubTokensOptions.CanNested) == 0 && t.hasNested()) return "Nested";
    if ((options & SubTokensOptions.CanTimeSeries) == 0 && t.hasTimeSeries()) return "TimeSeries";
    return null;
}

/** Where an UNGROUPED request may use the token. Aggregates are usable nowhere until results are grouped. */
export function tokenUsableIn(t: QueryToken): TokenUse[] {
    return (["filter", "column", "order"] as const)
        // A collection itself can be shown (one cell listing its rows), never compared: see its Count / Any / Element.
        .filter(use => use === "column" || !t.type.array)
        .filter(use => tokenNotAllowedReason(t, subTokensOptionsFor(use, false)) == null);
}
