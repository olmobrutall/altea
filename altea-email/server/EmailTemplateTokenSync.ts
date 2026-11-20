import "@altea/altea/server"; // installs Entity.save()/delete()
import { SafeConsole, Color } from "@altea/altea/server/safeConsole";
import { table } from "@altea/altea/server/table";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { SubTokensOptions } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import { TokenMigrationLogic } from "@altea/altea-user-assets/server/TokenMigrationLogic";
import { TokenSyncUtils, type SyncResult, type TokenPass } from "@altea/altea-user-assets/server/TokenSyncUtils";
import type { TokenSyncContext } from "@altea/altea-user-assets/server/TokenSyncContext";
import { DelayedConsole } from "@altea/altea-user-assets/server/DelayedConsole";
import { StringDistance } from "@altea/altea/server/sync/stringDistance";
import { TextTemplateParser } from "@altea/altea-templating/server/TextTemplateParser";
import {
    TemplateSynchronizationContext, TemplateSyncException,
} from "@altea/altea-templating/server/TemplateSync";
import { EmailTemplateEntity } from "../data/EmailTemplate";
import { EmailModelLogic } from "./EmailModelLogic";

// The EmailTemplate half of Signum's `TokenMigrationLogic.TokenSynchronizing` subscription
// (EmailTemplateLogic.TokenMigration_Sync / ProcessEmailTemplate), in Signum's order: the query tokens
// (from, recipients, filters, orders, filter values) when the template has a query, then the BODY TEXT
// of each message, which a model-only template has too.

export namespace EmailTemplateTokenSync {
    /** Signum's `AvoidSynchronizeTokens` — a host with thousands of templates can opt out. */
    export let avoidSynchronizeTokens = false;

    /** Registered by EmailLogic.start. */
    export function register(): void {
        TokenMigrationLogic.registerTokenSynchronizing("EmailTemplateLogic.tokenSynchronizing", run);
    }

    async function run(ctx: TokenSyncContext): Promise<void> {
        if (avoidSynchronizeTokens)
            return;

        const list = await ExecutionMode.global(async () =>
            await table(EmailTemplateEntity).toArray());

        for (const et of list)
            await processEmailTemplate(ctx, et);
    }

    async function processEmailTemplate(ctx: TokenSyncContext, et: EmailTemplateEntity): Promise<void> {
        if (ctx.mode === "Apply") {
            const known = ctx.knownAction(et);
            if (known != null) {
                try {
                    if (known === "Delete")
                        await deleteTemplate(ctx, et);
                    else if (known === "Regenerate")
                        await regenerateTemplate(ctx, et);
                } catch (e) {
                    ctx.logError(et, e);
                }
                return;
            }
        }

        await DelayedConsole.delay(() => SafeConsole.writeLineColor(Color.white, "EmailTemplate: " + et.name), () =>
            DelayedConsole.delay(() => SafeConsole.writeLine(" Query: " + (et.query?.key ?? " -- ")), () =>
                synchronizeEmailTemplate(ctx, et)));
    }

    async function synchronizeEmailTemplate(ctx: TokenSyncContext, et: EmailTemplateEntity): Promise<void> {
        try {
            const queryName = et.query == null ? undefined : QueryLogic.tryToQueryName(et.query.key);
            if (et.query != null && queryName == null) {
                SafeConsole.writeLineColor(Color.darkRed,
                    `  EmailTemplate '${et.name}': query '${et.query.key}' no longer exists`);
                return;
            }

            const changes: string[] = [];

            if (et.query != null && queryName != null) {
                // Signum's EmailTemplateEntity.ParseData options, per position. ProcessEmailTemplate never
                // removes, and regenerates when there is a model to regenerate from.
                const canAggregate = et.groupResults ? SubTokensOptions.CanAggregate : 0;
                const filterParse = SubTokensOptions.CanAnyAll | SubTokensOptions.CanElement | canAggregate;
                const pass = (options: SubTokensOptions, remainingText: string): TokenPass => ({
                    options,
                    allowRemoveToken: false,
                    allowReGenerate: et.model != null,
                    remainingText,
                });

                let r: SyncResult = "Continue";

                const from = et.from;
                if (from?.token != null)
                    r = await TokenSyncUtils.syncToken(ctx, queryName, from.token, pass(SubTokensOptions.CanElement, " From"), {
                        fix: t => { from.token = t; changes.push("From -> " + t.tokenString); },
                        remove: () => { from.token = null; changes.push("From removed"); },
                    });

                if (r === "Continue") r = await DelayedConsole.delay(() => SafeConsole.writeLine(" Recipients:"), async () => {
                    for (const rec of [...et.recipients]) {
                        if (rec.token == null)
                            continue;
                        const rr = await TokenSyncUtils.syncToken(ctx, queryName, rec.token, pass(SubTokensOptions.CanElement, " Recipient"), {
                            fix: t => { rec.token = t; changes.push("recipient -> " + t.tokenString); },
                            remove: () => { et.recipients.splice(et.recipients.indexOf(rec), 1); changes.push("recipient removed"); },
                        });
                        if (rr !== "Continue")
                            return rr;
                    }
                    return "Continue" as SyncResult;
                });

                if (r === "Continue") r = await TokenSyncUtils.syncFilters(ctx, queryName, et.filters,
                    pass(filterParse, " Filters"), changes);
                if (r === "Continue") r = await TokenSyncUtils.syncOrders(ctx, queryName, et.orders,
                    pass(SubTokensOptions.CanElement | canAggregate, " Orders"), changes);
                if (r === "Continue") r = await TokenSyncUtils.syncFilterValues(ctx, et.query.key, queryName, et.filters,
                    filterParse, changes);

                if (r !== "Continue") {
                    await abandon(ctx, et, r);
                    return;
                }
            }

            // The BODY-TEXT pass: Signum's `TextTemplateParser.Synchronize` over each message's Subject and
            // Text, with a context per message.
            let bodyTouched = false;
            try {
                const modelType = et.model == null ? undefined : EmailModelLogic.toType(et.model);
                for (const m of et.messages) {
                    const sc = new TemplateSynchronizationContext(et, ctx, new StringDistance(), queryName, modelType);

                    const newSubject = await TextTemplateParser.synchronize(m.subject, sc);
                    if (newSubject != m.subject) { m.subject = newSubject!; bodyTouched = true; changes.push("message subject updated"); }

                    const newText = await TextTemplateParser.synchronize(m.text, sc);
                    if (newText != m.text) { m.text = newText!; bodyTouched = true; changes.push("message text updated"); }
                }
            } catch (e) {
                if (!(e instanceof TemplateSyncException))
                    throw e;
                await abandon(ctx, et, e.result as SyncResult);
                return;
            }

            TokenSyncUtils.reportChanges(changes);

            if ((changes.length > 0 || bodyTouched) && ctx.mode === "Apply")
                await ExecutionMode.global(() => Transaction.forceNew(async () => { await et.save(); }));
        } catch (e) {
            ctx.logError(et, e);
        }
    }

    async function abandon(ctx: TokenSyncContext, et: EmailTemplateEntity, r: SyncResult): Promise<void> {
        switch (r) {
            case "SkipEntity": TokenSyncUtils.skipEntity(ctx, et); return;
            case "DeleteEntity": await deleteTemplate(ctx, et); return;
            case "RegenerateEntity": await regenerateTemplate(ctx, et); return;
            default: throw new Error(`Unexpected ${r}`);
        }
    }

    async function deleteTemplate(ctx: TokenSyncContext, et: EmailTemplateEntity): Promise<void> {
        if (ctx.mode === "Record")
            ctx.addUserAssetAction(et, "Delete");
        else
            await ExecutionMode.global(() => Transaction.forceNew(async () => { await et.delete(); }));
    }

    /** Signum's RegenerateEmailTemplate: the model's default template, saved over this one. */
    async function regenerateTemplate(ctx: TokenSyncContext, et: EmailTemplateEntity): Promise<void> {
        if (ctx.mode === "Record") {
            ctx.addUserAssetAction(et, "Regenerate");
            return;
        }

        const model = et.model;
        if (model == null)
            return;

        await ExecutionMode.global(() => Transaction.forceNew(async () => {
            TokenSyncUtils.overwriteWith(et, await EmailModelLogic.createDefaultTemplateInternal(model));
            await et.save();
        }));
    }
}
