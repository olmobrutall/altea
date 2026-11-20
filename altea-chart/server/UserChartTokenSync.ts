import "@altea/altea/server"; // installs Entity.save()/delete()
import { SafeConsole, Color } from "@altea/altea/server/safeConsole";
import { table } from "@altea/altea/server/table";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { TokenMigrationLogic } from "@altea/altea-user-assets/server/TokenMigrationLogic";
import { TokenSyncUtils } from "@altea/altea-user-assets/server/TokenSyncUtils";
import type { TokenSyncContext } from "@altea/altea-user-assets/server/TokenSyncContext";
import { UserChartEntity } from "../data/UserChart";

// The UserChart half of Signum's `TokenMigrationLogic.TokenSynchronizing` subscription
// (UserChartLogic.TokenMigration_Sync / ProcessUserChart). A chart has no `groupResults` and no orders;
// its tokens are resolved as grouped, since its value columns are aggregates.

export namespace UserChartTokenSync {
    /** Registered by ChartLogic.start. */
    export function register(): void {
        TokenMigrationLogic.registerTokenSynchronizing("UserChartLogic.tokenSynchronizing", run);
    }

    async function run(ctx: TokenSyncContext): Promise<void> {
        const list = await ExecutionMode.global(async () =>
            await table(UserChartEntity).toArray());

        for (const uc of list)
            await processUserChart(ctx, uc);
    }

    async function processUserChart(ctx: TokenSyncContext, uc: UserChartEntity): Promise<void> {
        if (ctx.mode === "Apply") {
            const known = ctx.knownAction(uc);
            if (known != null) {
                try {
                    if (known === "Delete")
                        await deleteUserChart(ctx, uc);
                } catch (e) {
                    ctx.logError(uc, e);
                }
                return;
            }
        }

        try {
            const queryName = QueryLogic.tryToQueryName(uc.query.key);
            if (queryName == null) {
                SafeConsole.writeLineColor(Color.darkRed,
                    `  UserChart '${uc.displayName}': query '${uc.query.key}' no longer exists`);
                return;
            }

            const changes: string[] = [];
            const options = TokenSyncUtils.tokenOptions(true);

            let r = await TokenSyncUtils.syncFilters(ctx, queryName, uc.filters, options, changes);

            for (const col of uc.columns) {
                if (r !== "Continue")
                    break;
                const el = col.element;
                if (el.token == null)
                    continue;

                r = await TokenSyncUtils.syncToken(ctx, queryName, el.token, TokenSyncUtils.columnOptions(options),
                    el.displayName != null && el.displayName !== "" ? ` '${el.displayName}'` : null, {
                        fix: t => { el.token = t; changes.push("column -> " + t.tokenString); },
                        // A chart column is POSITIONAL (the script binds column 0, 1, 2), so it is cleared, as
                        // Signum does, never dropped.
                        remove: () => { el.token = null; changes.push("column token removed"); },
                    });
            }

            if (r === "Continue") r = await TokenSyncUtils.syncFilterValues(ctx, uc.query.key, queryName, uc.filters, options, changes);

            if (r === "SkipEntity")
                return;

            if (r === "DeleteEntity") {
                await deleteUserChart(ctx, uc);
                return;
            }

            TokenSyncUtils.reportChanges(changes);

            if (changes.length > 0 && ctx.mode === "Apply")
                await ExecutionMode.global(() => Transaction.forceNew(async () => { await uc.save(); }));
        } catch (e) {
            ctx.logError(uc, e);
        }
    }

    async function deleteUserChart(ctx: TokenSyncContext, uc: UserChartEntity): Promise<void> {
        if (ctx.mode === "Record")
            ctx.addUserAssetAction(uc, "Delete");
        else
            await ExecutionMode.global(() => Transaction.forceNew(async () => { await uc.delete(); }));
    }
}
