import { SafeConsole, Color } from "@altea/altea/server/safeConsole";
import { SubTokensOptions } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import type { QueryName } from "@altea/altea/data/dynamicQuery/queryUtils";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { FilterOperation, OrderType, type FilterOperationKeys } from "@altea/altea/data/dynamicQueries";
import { Enum } from "@altea/altea/data/enum";
import type { Entity } from "@altea/altea/data/entity";
import type { IUserAssetEntity } from "../data/UserAssets";
import { QueryTokenEmbedded, type QueryFilterBaseEntity } from "../data/Queries";
import { QueryTokenSynchronizer } from "./QueryTokenSynchronizer";
import { DelayedConsole } from "./DelayedConsole";
import type { TokenSyncContext } from "./TokenSyncContext";

// The filter / column / order / filter-value passes that Signum's TokenMigration_Sync subscribers each write
// inline. A subscriber calls the ones its asset has, in Signum's order, and stops at the first answer that is
// not "Continue". Rows are spliced IN PLACE, so the saver's snapshot diff sees a removal.

/** `Continue` when the asset may go on to its next pass; otherwise what was decided for the whole asset. */
export type SyncResult = "Continue" | "SkipEntity" | "DeleteEntity" | "RegenerateEntity";

/** How one position of an asset is checked and repaired. */
export interface TokenPass {
    /**
     * The asset's own parse options for the position (Signum's `ParseData`): a token that resolves with them
     * is left alone, and the picker offers exactly them. Signum hands `FixToken` a different set, which
     * could not reach a valid token or could pick one the asset then fails to parse.
     */
    options: SubTokensOptions;
    allowRemoveToken: boolean;
    allowReGenerate: boolean;
    /** Printed after the token. Filters and orders print their operation / direction when it is omitted. */
    remainingText?: string | null;
}

export interface TokenRepair {
    fix(token: QueryTokenEmbedded): void;
    remove(): void;
}

export namespace TokenSyncUtils {

    export async function syncToken(
        ctx: TokenSyncContext,
        queryName: QueryName,
        token: QueryTokenEmbedded,
        pass: TokenPass,
        repair: TokenRepair,
    ): Promise<SyncResult> {
        const fixed = await QueryTokenSynchronizer.fixTokenEmbedded(ctx, token, queryName, pass.options, {
            remainingText: pass.remainingText,
            allowRemoveToken: pass.allowRemoveToken,
            allowReGenerate: pass.allowReGenerate,
        });

        switch (fixed.result) {
            case "Fix": repair.fix(fixed.token!); return "Continue";
            case "RemoveToken": repair.remove(); return "Continue";
            case "SkipEntity": return "SkipEntity";
            case "DeleteEntity": return "DeleteEntity";
            case "RegenerateEntity": return "RegenerateEntity";
            default: return "Continue";
        }
    }

    export async function syncFilters<F extends QueryFilterBaseEntity>(
        ctx: TokenSyncContext,
        queryName: QueryName,
        filters: F[],
        pass: TokenPass,
        changes: string[],
    ): Promise<SyncResult> {
        return DelayedConsole.delay(() => SafeConsole.writeLine(" Filters:"), async (): Promise<SyncResult> => {
            for (const filter of [...filters]) {
                if (filter.token == null)
                    continue; // a GROUP row carries no token of its own

                const r = await syncToken(ctx, queryName, filter.token,
                    { ...pass, remainingText: pass.remainingText !== undefined ? pass.remainingText : filterText(filter) }, {
                        fix: t => { filter.token = t; changes.push("filter -> " + t.tokenString); },
                        remove: () => { removeFrom(filters, filter); changes.push("filter removed"); },
                    });
                if (r !== "Continue")
                    return r;
            }
            return "Continue";
        });
    }

    /**
     * A column and its summary token. A broken summary is CLEARED, since it is an extra on the column; it is
     * parsed with the column's options plus aggregates, as Signum's QueryColumnEmbedded.ParseData does.
     */
    export async function syncColumns<C extends {
        token: QueryTokenEmbedded;
        displayName: string | null;
        summaryToken: QueryTokenEmbedded | null;
    }>(
        ctx: TokenSyncContext,
        queryName: QueryName,
        columns: C[],
        pass: TokenPass,
        changes: string[],
    ): Promise<SyncResult> {
        return DelayedConsole.delay(() => SafeConsole.writeLine(" Columns:"), async (): Promise<SyncResult> => {
            for (const col of [...columns]) {
                const label = col.displayName != null && col.displayName !== "" ? ` '${col.displayName}'` : null;

                let r = await syncToken(ctx, queryName, col.token, { ...pass, remainingText: label }, {
                    fix: t => { col.token = t; changes.push("column -> " + t.tokenString); },
                    remove: () => { removeFrom(columns, col); changes.push("column removed"); },
                });
                if (r !== "Continue")
                    return r;

                if (col.summaryToken != null) {
                    r = await syncToken(ctx, queryName, col.summaryToken, {
                        ...pass,
                        options: pass.options | SubTokensOptions.CanAggregate,
                        remainingText: label == null ? null : label + " (Summary)",
                    }, {
                        fix: t => { col.summaryToken = t; changes.push("summary -> " + t.tokenString); },
                        remove: () => { col.summaryToken = null; changes.push("summary token removed"); },
                    });
                    if (r !== "Continue")
                        return r;
                }
            }
            return "Continue";
        });
    }

    export async function syncOrders<O extends { token: QueryTokenEmbedded; orderType: OrderType }>(
        ctx: TokenSyncContext,
        queryName: QueryName,
        orders: O[],
        pass: TokenPass,
        changes: string[],
    ): Promise<SyncResult> {
        return DelayedConsole.delay(() => SafeConsole.writeLine(" Orders:"), async (): Promise<SyncResult> => {
            for (const ord of [...orders]) {
                const r = await syncToken(ctx, queryName, ord.token, {
                    ...pass,
                    remainingText: pass.remainingText !== undefined ? pass.remainingText
                        : " " + Enum.toName(OrderType, ord.orderType),
                }, {
                    fix: t => { ord.token = t; changes.push("order -> " + t.tokenString); },
                    remove: () => { removeFrom(orders, ord); changes.push("order removed"); },
                });
                if (r !== "Continue")
                    return r;
            }
            return "Continue";
        });
    }

    /**
     * The filter VALUES: a token can resolve while its value no longer means anything (a Lite whose type
     * was renamed, an enum member that is gone). Every repair re-runs the check, as Signum's `goto retry`.
     * `options` are the filters' own: they resolve the token the value is checked against, and are what
     * "Fix Token Instead" offers.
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
                resolvedToken = QueryLogic.getToken(queryName, item.token.tokenString, options);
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
                        const t = await QueryTokenSynchronizer.fixToken(ctx, item.token.tokenString, queryName, options,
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

    /** Signum's `Skip*`: the decision is recorded so Apply leaves the asset alone; Apply itself does nothing. */
    export function skipEntity(ctx: TokenSyncContext, entity: IUserAssetEntity): void {
        if (ctx.mode === "Record")
            ctx.addUserAssetAction(entity, "Skip");
    }

    /**
     * The Apply half of Signum's `Regenerate*`, which saves a template built from the model's default over
     * the stored one (same id). Here the fresh template's fields are copied onto the RETRIEVED one, so the
     * saver's snapshot diff drops the old collection rows instead of leaving them behind.
     */
    export function overwriteWith<T extends Entity>(target: T, source: T): void {
        const skip = new Set(["id", "isNew", "rowVersion", "_snapshot"]);
        for (const key of Object.keys(source)) {
            const value = (source as Record<string, unknown>)[key];
            if (skip.has(key) || value === undefined)
                continue;
            (target as Record<string, unknown>)[key] = value;
        }
    }

    /** Prints what was changed on one asset, the way the runner shows it for review. */
    export function reportChanges(changes: string[]): void {
        if (changes.length === 0)
            return;
        DelayedConsole.flush();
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
