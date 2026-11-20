import "@altea/altea/server"; // installs Entity.save()/delete()
import { SafeConsole, Color } from "@altea/altea/server/safeConsole";
import { table } from "@altea/altea/server/table";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { SubTokensOptions, type QueryToken } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import type { QueryName } from "@altea/altea/data/dynamicQuery/queryUtils";
import { TokenMigrationLogic } from "@altea/altea-user-assets/server/TokenMigrationLogic";
import { TokenSyncUtils, type SyncResult } from "@altea/altea-user-assets/server/TokenSyncUtils";
import type { TokenSyncContext } from "@altea/altea-user-assets/server/TokenSyncContext";
import { DelayedConsole } from "@altea/altea-user-assets/server/DelayedConsole";
import { UserChartEntity, type UserChartEntity_Column, type UserChartEntity_Parameter } from "../data/UserChart";
import { getChartScriptFunc } from "../data/ChartRequest";
import type { ChartScript } from "../data/ChartScript";

// The UserChart half of Signum's `TokenMigrationLogic.TokenSynchronizing` subscription
// (UserChartLogic.TokenMigration_Sync / ProcessUserChart).
//
// Signum reads each column's ScriptColumn and each parameter's ScriptParameter off bindings PostRetrieving
// made; altea binds nothing on the server, so they are looked up here by position and by name.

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
                    // Regenerate is not meaningful for a UserChart; Signum treats it as Skip.
                    if (known === "Delete")
                        await deleteUserChart(ctx, uc);
                } catch (e) {
                    ctx.logError(uc, e);
                }
                return;
            }
        }

        await DelayedConsole.delay(() => SafeConsole.writeLineColor(Color.white, "UserChart: " + uc.displayName), () =>
            DelayedConsole.delay(() => SafeConsole.writeLine(" ChartScript: " + uc.chartScript.toString()), () =>
                DelayedConsole.delay(() => SafeConsole.writeLine(" Query: " + uc.query.key), () =>
                    synchronizeUserChart(ctx, uc))));
    }

    async function synchronizeUserChart(ctx: TokenSyncContext, uc: UserChartEntity): Promise<void> {
        try {
            const queryName = QueryLogic.tryToQueryName(uc.query.key);
            if (queryName == null) {
                SafeConsole.writeLineColor(Color.darkRed,
                    `  UserChart '${uc.displayName}': query '${uc.query.key}' no longer exists`);
                return;
            }

            const script = getChartScriptFunc!(uc.chartScript);
            const changes: string[] = [];

            // Signum's UserChartEntity.ParseData options, per position.
            const canTimeSeries = uc.chartTimeSeries != null ? SubTokensOptions.CanTimeSeries : 0;
            const filterParse = SubTokensOptions.CanElement | SubTokensOptions.CanAnyAll | SubTokensOptions.CanAggregate | canTimeSeries;
            const columnParse = SubTokensOptions.CanElement | SubTokensOptions.CanAggregate | canTimeSeries;
            const columns = [...uc.columns].sort((a, b) => a.rowOrder - b.rowOrder);

            let r = await TokenSyncUtils.syncFilters(ctx, queryName, uc.filters, {
                options: filterParse,
                allowRemoveToken: true,
                allowReGenerate: false,
            }, changes);

            if (r === "Continue") r = await DelayedConsole.delay(() => SafeConsole.writeLine(" Columns:"), async () => {
                for (const [i, col] of columns.entries()) {
                    const el = col.element;
                    if (el.token == null)
                        continue;

                    const scriptColumn = script.columns[i];
                    const cr = await TokenSyncUtils.syncToken(ctx, queryName, el.token, {
                        options: columnParse,
                        allowRemoveToken: scriptColumn?.isOptional ?? true,
                        allowReGenerate: false,
                        remainingText: scriptColumn == null ? null : " " + scriptColumn.displayName,
                    }, {
                        fix: t => { el.token = t; changes.push("column -> " + t.tokenString); },
                        // A chart column is POSITIONAL (the script binds column 0, 1, 2): cleared, never dropped.
                        remove: () => { el.token = null; changes.push("column token removed"); },
                    });
                    if (cr !== "Continue")
                        return cr;
                }
                return "Continue" as SyncResult;
            });

            if (r === "Continue") r = await TokenSyncUtils.syncFilterValues(ctx, uc.query.key, queryName, uc.filters, filterParse, changes);
            if (r === "Continue") r = await syncParameters(ctx, uc, script, columns, queryName, columnParse, changes);

            if (r === "SkipEntity" || r === "RegenerateEntity") {
                TokenSyncUtils.skipEntity(ctx, uc);
                return;
            }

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

    /**
     * Signum's tail of ProcessUserChart: `uc.FixParameters(column)` for every column — a parameter bound to a
     * column whose value no longer fits that column's token goes back to its default — then every parameter
     * whose value still does not validate is asked about (`FixParameter`, retried until it does).
     */
    async function syncParameters(
        ctx: TokenSyncContext,
        uc: UserChartEntity,
        script: ChartScript,
        columns: UserChartEntity_Column[],
        queryName: QueryName,
        columnParse: SubTokensOptions,
        changes: string[],
    ): Promise<SyncResult> {
        const tokens = columns.map(c => resolve(queryName, c.element.token?.tokenString, columnParse));
        const scriptParameters = script.allParameters();
        const scriptParameterOf = (p: UserChartEntity_Parameter) => scriptParameters.find(sp => sp.name === p.element.name);
        const tokenOf = (columnIndex: number | null): QueryToken | null =>
            columnIndex == null ? null : tokens[columnIndex] ?? null;

        for (const p of uc.parameters) {
            const sp = scriptParameterOf(p);
            if (sp?.columnIndex == null)
                continue;
            const token = tokenOf(sp.columnIndex);
            if (sp.validate(p.element.value, token) != null) {
                p.element.value = sp.defaultValueFor(token);
                changes.push(`parameter ${p.element.name} -> ${p.element.value}`);
            }
        }

        for (const p of [...uc.parameters]) {
            const sp = scriptParameterOf(p);
            if (sp == null)
                continue;

            for (;;) {
                const error = sp.validate(p.element.value, tokenOf(sp.columnIndex));
                if (error == null)
                    break;

                if (ctx.recording == null)
                    throw new Error(`Chart parameter '${sp.name}' = '${p.element.value}' is not valid (${error}). `
                        + `Apply mode does not prompt — fix the chart first.`);

                DelayedConsole.flush();
                SafeConsole.writeLineColor(Color.white, `Parameter Name: ${sp.name}`);
                SafeConsole.writeLineColor(Color.white, `CurrentValue: ${p.element.value}`);
                SafeConsole.writeLineColor(Color.white, `Error: ${error}.`);
                SafeConsole.writeLineColor(Color.yellow, "- s: Skip entity");
                SafeConsole.writeLineColor(Color.darkRed, "- r: Remove parameter");
                SafeConsole.writeLineColor(Color.red, "- d: Delete entity");
                SafeConsole.writeLineColor(Color.green, "- freeText: New value");

                const answer = await SafeConsole.askString("");
                const a = answer.toLowerCase();
                if (a === "s") return "SkipEntity";
                if (a === "d") return "DeleteEntity";
                if (a === "r") {
                    uc.parameters.splice(uc.parameters.indexOf(p), 1);
                    changes.push("parameter removed");
                    break;
                }
                p.element.value = answer;
                changes.push("parameter -> " + answer);
            }
        }

        return "Continue";
    }

    function resolve(queryName: QueryName, tokenString: string | undefined, options: SubTokensOptions): QueryToken | null {
        if (tokenString == null)
            return null;
        try {
            return QueryLogic.getToken(queryName, tokenString, options);
        } catch {
            return null;
        }
    }

    async function deleteUserChart(ctx: TokenSyncContext, uc: UserChartEntity): Promise<void> {
        if (ctx.mode === "Record")
            ctx.addUserAssetAction(uc, "Delete");
        else
            await ExecutionMode.global(() => Transaction.forceNew(async () => { await uc.delete(); }));
    }
}
