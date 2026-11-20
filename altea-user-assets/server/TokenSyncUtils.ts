import { SafeConsole, Color } from "@altea/altea/server/safeConsole";
import { SubTokensOptions } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import type { QueryName } from "@altea/altea/data/dynamicQuery/queryUtils";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { FilterOperation, type FilterOperationKeys } from "@altea/altea/data/dynamicQueries";
import { Enum } from "@altea/altea/data/enum";
import { QueryTokenEmbedded, type QueryFilterBaseEntity } from "../data/Queries";
import { QueryTokenSynchronizer } from "./QueryTokenSynchronizer";
import type { TokenSyncContext } from "./TokenSyncContext";

// The filter / column / order / filter-value passes that Signum's TokenMigration_Sync subscribers each write
// inline. A subscriber calls the ones its asset has, in Signum's order, and stops at the first answer that is
// not "Continue". Rows are spliced IN PLACE, so the saver's snapshot diff sees a removal.

/** `Continue` when the asset may go on to its next pass; otherwise what was decided for the whole asset. */
export type SyncResult = "Continue" | "SkipEntity" | "DeleteEntity";

export interface TokenRepair {
    fix(token: QueryTokenEmbedded): void;
    remove(): void;
}

export namespace TokenSyncUtils {

    /** Grouping is what makes an aggregate legal in a token. */
    export function tokenOptions(groupResults: boolean): SubTokensOptions {
        return groupResults
            ? SubTokensOptions.CanElement | SubTokensOptions.CanAggregate
            : SubTokensOptions.CanElement;
    }

    export function columnOptions(options: SubTokensOptions): SubTokensOptions {
        return options | SubTokensOptions.CanManual | SubTokensOptions.CanToArray
            | SubTokensOptions.CanSnippet | SubTokensOptions.CanOperation;
    }

    /** One stored token. Removal is the caller's to define: a chart column clears its slot rather than dropping it. */
    export async function syncToken(
        ctx: TokenSyncContext,
        queryName: QueryName,
        token: QueryTokenEmbedded,
        options: SubTokensOptions,
        remainingText: string | null,
        repair: TokenRepair,
    ): Promise<SyncResult> {
        const fixed = await QueryTokenSynchronizer.fixTokenEmbedded(ctx, token, queryName, options,
            { remainingText, allowRemoveToken: true, allowReGenerate: false });

        switch (fixed.result) {
            case "Fix": repair.fix(fixed.token!); return "Continue";
            case "RemoveToken": repair.remove(); return "Continue";
            case "SkipEntity": return "SkipEntity";
            case "DeleteEntity": return "DeleteEntity";
            default: return "Continue";
        }
    }

    export async function syncFilters<F extends QueryFilterBaseEntity>(
        ctx: TokenSyncContext,
        queryName: QueryName,
        filters: F[],
        options: SubTokensOptions,
        changes: string[],
    ): Promise<SyncResult> {
        for (const filter of [...filters]) {
            if (filter.token == null)
                continue; // a GROUP row carries no token of its own

            const r = await syncToken(ctx, queryName, filter.token, options | SubTokensOptions.CanAnyAll,
                filterText(filter), {
                    fix: t => { filter.token = t; changes.push("filter -> " + t.tokenString); },
                    remove: () => { removeFrom(filters, filter); changes.push("filter removed"); },
                });
            if (r !== "Continue")
                return r;
        }
        return "Continue";
    }

    /** A column and its summary token; a broken summary is CLEARED, since it is an extra on the column. */
    export async function syncColumns<C extends {
        token: QueryTokenEmbedded;
        displayName: string | null;
        summaryToken: QueryTokenEmbedded | null;
    }>(
        ctx: TokenSyncContext,
        queryName: QueryName,
        columns: C[],
        options: SubTokensOptions,
        changes: string[],
    ): Promise<SyncResult> {
        for (const col of [...columns]) {
            const label = col.displayName != null && col.displayName !== "" ? ` '${col.displayName}'` : null;

            let r = await syncToken(ctx, queryName, col.token, columnOptions(options), label, {
                fix: t => { col.token = t; changes.push("column -> " + t.tokenString); },
                remove: () => { removeFrom(columns, col); changes.push("column removed"); },
            });
            if (r !== "Continue")
                return r;

            if (col.summaryToken != null) {
                r = await syncToken(ctx, queryName, col.summaryToken, options | SubTokensOptions.CanAggregate,
                    label == null ? null : label + " (Summary)", {
                        fix: t => { col.summaryToken = t; changes.push("summary -> " + t.tokenString); },
                        remove: () => { col.summaryToken = null; changes.push("summary token removed"); },
                    });
                if (r !== "Continue")
                    return r;
            }
        }
        return "Continue";
    }

    export async function syncOrders<O extends { token: QueryTokenEmbedded }>(
        ctx: TokenSyncContext,
        queryName: QueryName,
        orders: O[],
        options: SubTokensOptions,
        changes: string[],
    ): Promise<SyncResult> {
        for (const ord of [...orders]) {
            const r = await syncToken(ctx, queryName, ord.token, options, null, {
                fix: t => { ord.token = t; changes.push("order -> " + t.tokenString); },
                remove: () => { removeFrom(orders, ord); changes.push("order removed"); },
            });
            if (r !== "Continue")
                return r;
        }
        return "Continue";
    }

    /**
     * The filter VALUES: a token can resolve while its value no longer means anything (a Lite whose type
     * was renamed, an enum member that is gone). Every repair re-runs the check, as Signum's `goto retry`.
     */
    export async function syncFilterValues<F extends QueryFilterBaseEntity>(
        ctx: TokenSyncContext,
        queryKey: string,
        queryName: QueryName,
        filters: F[],
        options: SubTokensOptions,
        changes: string[],
    ): Promise<SyncResult> {
        for (const item of [...filters]) {
            if (item.isGroup || item.token == null)
                continue;

            let resolvedToken;
            try {
                resolvedToken = QueryLogic.getToken(queryName, item.token.tokenString, options | SubTokensOptions.CanAnyAll);
            } catch {
                continue; // the token itself is still broken; nothing to say about its value
            }

            // Values already tried for the current token and operation. Seeing one again means the
            // repairs go round in a circle (`A→A`, or `A→B` and `B→A` in the history) and would never stop.
            const tried = new Set<string | null>([item.valueString]);

            retry: for (;;) {
                const fixed = await QueryTokenSynchronizer.fixValue(ctx, queryKey, item.token.tokenString,
                    resolvedToken, item.valueString, {
                        allowRemoveToken: true,
                        isListOrPair: isListOrPair(item.operation),
                        fixInstead: true,
                    });

                switch (fixed.result) {
                    case "Nothing":
                        break retry;
                    case "RemoveToken":
                        removeFrom(filters, item); changes.push("filter value removed");
                        break retry;
                    case "Fix":
                        if (tried.has(fixed.valueString))
                            throw new Error(`Filter value '${item.valueString}' of '${item.token.tokenString}' `
                                + `is repaired to '${fixed.valueString}', which was already found invalid: `
                                + `the FilterValue history goes round in a circle.`);
                        tried.add(fixed.valueString);
                        item.valueString = fixed.valueString; changes.push("filter value -> " + fixed.valueString);
                        continue retry;
                    case "FixTokenInstead": {
                        const t = await QueryTokenSynchronizer.fixToken(ctx, item.token.tokenString, queryName,
                            SubTokensOptions.CanAnyAll | SubTokensOptions.CanElement | SubTokensOptions.CanAggregate,
                            {
                                remainingText: filterText(item),
                                allowRemoveToken: true,
                                allowReGenerate: false,
                                forceChange: true,
                            });
                        switch (t.result) {
                            case "RemoveToken":
                                removeFrom(filters, item); changes.push("filter removed");
                                break retry;
                            case "Fix":
                                item.token = QueryTokenEmbedded.create({ tokenString: t.token!.fullKey() });
                                resolvedToken = t.token!;
                                tried.clear(); tried.add(item.valueString);
                                changes.push("filter -> " + item.token.tokenString);
                                continue retry;
                            case "SkipEntity": return "SkipEntity";
                            case "DeleteEntity": return "DeleteEntity";
                            default: break retry;
                        }
                    }
                    case "FixOperationInstead": {
                        const picked = await SafeConsole.askOptions(
                            `New filter operation for: ${item.token.tokenString}${filterText(item)}?`,
                            ...Enum.values(FilterOperation));
                        if (picked != null) {
                            item.operation = Enum.toValue(FilterOperation, picked as FilterOperationKeys);
                            tried.clear(); tried.add(item.valueString);
                            changes.push("filter operation -> " + picked);
                        }
                        continue retry;
                    }
                    case "SkipEntity": return "SkipEntity";
                    case "DeleteEntity": return "DeleteEntity";
                    default: break retry;
                }
            }
        }
        return "Continue";
    }

    /** Prints what was changed on one asset, the way the runner shows it for review. */
    export function reportChanges(changes: string[]): void {
        if (changes.length > 0)
            SafeConsole.writeLineColor(Color.darkGreen, "    " + changes.join(", "));
    }

    function removeFrom<T>(rows: T[], row: T): void {
        const i = rows.indexOf(row);
        if (i >= 0)
            rows.splice(i, 1);
    }

    function filterText(filter: QueryFilterBaseEntity): string {
        const op = filter.operation == null ? "" : Enum.toName(FilterOperation, filter.operation);
        return ` ${op} ${filter.valueString ?? ""}`;
    }

    function isListOrPair(operation: FilterOperation | null): boolean {
        return operation === FilterOperation.IsIn || operation === FilterOperation.IsNotIn;
    }
}
