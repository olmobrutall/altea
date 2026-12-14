import "@altea/altea/server"; // installs Entity.save()/delete()
import { SafeConsole, Color } from "@altea/altea/server/safeConsole";
import { table } from "@altea/altea/server/table";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { StringDistance } from "@altea/altea/server/sync/stringDistance";
import { TokenMigrationLogic } from "@altea/altea-user-assets/server/TokenMigrationLogic";
import { TokenSyncUtils, type SyncResult, type TokenPass } from "@altea/altea-user-assets/server/TokenSyncUtils";
import { SubTokensOptions } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import type { TokenSyncContext } from "@altea/altea-user-assets/server/TokenSyncContext";
import { DelayedConsole } from "@altea/altea-user-assets/server/DelayedConsole";
import { TextTemplateParser } from "@altea/altea-templating/server/TextTemplateParser";
import {
    TemplateSynchronizationContext, TemplateSyncException,
} from "@altea/altea-templating/server/TemplateSync";
import type { ValueProviderBase } from "@altea/altea-templating/server/ValueProviders";
import { ScopedDictionary } from "@altea/altea-templating/server/TemplateUtils";
import { OfficeTemplateEntity } from "../data/OfficeTemplate";
import { OxmlPackage } from "./oxml/OxmlPackage";
import { OfficeTemplateParser } from "./OfficeTemplateParser";
import { BaseNode } from "./OfficeTemplateNodes";
import { OfficeModelLogic, type OfficeModelType } from "./OfficeModelLogic";
import { prepareSpreadsheet } from "./spreadsheet/SpreadsheetUtils";
import type { Type, BaseEntity } from "@altea/altea/data/entity";

// The OfficeTemplate half of Signum's `TokenMigrationLogic.TokenSynchronizing` subscription
// (WordTemplateLogic.TokenMigration_Sync / ProcessWordTemplate — `Word*` is `Office*` here, see
// data/OfficeTemplate's naming divergence).
//
// SCOPE — all three halves, in Signum's order:
//
//  1. the DOCUMENT, where `@[Customer.Name]` / `@foreach[Details]` live inside the .docx/.pptx/.xlsx
//     bytes — the same `TemplateSynchronizationContext` @altea/altea-templating drives over text, walked
//     over a different tree (`OfficeTemplateNodes`' own `synchronize` per node);
//  2. the stored QUERY tokens (filters, orders, filter values), when the template has a query;
//  3. the FILE NAME, which is itself a text template.
//
// (1) and (3) take a context EACH, as Signum does.

export namespace OfficeTemplateTokenSync {
    export let avoidSynchronizeTokens = false;

    /** Registered by OfficeTemplateLogic.start. */
    export function register(): void {
        TokenMigrationLogic.registerTokenSynchronizing("OfficeTemplateLogic.tokenSynchronizing", run);
    }

    async function run(ctx: TokenSyncContext): Promise<void> {
        if (avoidSynchronizeTokens)
            return;

        const list = await ExecutionMode.global(async () =>
            await table(OfficeTemplateEntity).toArray());

        for (const ot of list)
            await processTemplate(ctx, ot);
    }

    async function processTemplate(ctx: TokenSyncContext, ot: OfficeTemplateEntity): Promise<void> {
        if (ctx.mode === "Apply") {
            const known = ctx.knownAction(ot);
            if (known != null) {
                try {
                    if (known === "Delete")
                        await deleteTemplate(ctx, ot);
                    else if (known === "Regenerate")
                        await regenerateTemplate(ctx, ot);
                } catch (e) {
                    ctx.logError(ot, e);
                }
                return;
            }
        }

        await DelayedConsole.delay(() => SafeConsole.writeLineColor(Color.white, "OfficeTemplate: " + ot.name), () =>
            DelayedConsole.delay(() => SafeConsole.writeLine(" Query: " + (ot.query?.key ?? "-")), () =>
                synchronizeTemplate(ctx, ot)));
    }

    async function synchronizeTemplate(ctx: TokenSyncContext, ot: OfficeTemplateEntity): Promise<void> {
        try {
            const queryName = ot.query == null ? undefined : QueryLogic.tryToQueryName(ot.query.key);
            if (ot.query != null && queryName == null) {
                SafeConsole.writeLineColor(Color.darkRed,
                    `  OfficeTemplate '${ot.name}': query '${ot.query.key}' no longer exists`);
                return;
            }

            const changes: string[] = [];
            const modelType = ot.model == null ? undefined : OfficeModelLogic.toType(ot.model);

            // (1) the DOCUMENT.
            try {
                if (await synchronizeDocument(ctx, ot, queryName, modelType))
                    changes.push("document tokens rewritten");
            } catch (e) {
                if (!(e instanceof TemplateSyncException))
                    throw e;
                await abandon(ctx, ot, e.result as SyncResult);
                return;
            }

            // (2) the QUERY tokens, with Signum's WordTemplateEntity.ParseData options per position.
            // ProcessWordTemplate never removes, and regenerates when there is a model.
            if (ot.query != null && queryName != null) {
                const canAggregate = ot.groupResults ? SubTokensOptions.CanAggregate : 0;
                const filterParse = SubTokensOptions.CanElement | SubTokensOptions.CanNested | canAggregate | SubTokensOptions.CanAnyAll;
                const pass = (options: SubTokensOptions, remainingText: string): TokenPass => ({
                    options,
                    allowRemoveToken: false,
                    allowReGenerate: ot.model != null,
                    remainingText,
                });

                let r = await TokenSyncUtils.syncFilters(ctx, queryName, ot.filters, pass(filterParse, " Filters"), changes);
                if (r === "Continue") r = await TokenSyncUtils.syncOrders(ctx, queryName, ot.orders,
                    pass(SubTokensOptions.CanElement | SubTokensOptions.CanNested | canAggregate, " Orders"), changes);
                if (r === "Continue") r = await TokenSyncUtils.syncFilterValues(ctx, ot.query.key, queryName, ot.filters,
                    filterParse, changes);

                if (r !== "Continue") {
                    await abandon(ctx, ot, r);
                    return;
                }
            }

            // (3) the FILE NAME, itself a text template.
            try {
                const sc = new TemplateSynchronizationContext(ot, ctx, new StringDistance(), queryName, modelType);
                const newFileName = await TextTemplateParser.synchronize(ot.fileName, sc);
                if (newFileName != ot.fileName) {
                    ot.fileName = newFileName!;
                    changes.push("FileName -> " + newFileName);
                }
            } catch (e) {
                if (!(e instanceof TemplateSyncException))
                    throw e;
                await abandon(ctx, ot, e.result as SyncResult);
                return;
            }

            TokenSyncUtils.reportChanges(changes);

            if (changes.length > 0 && ctx.mode === "Apply")
                await ExecutionMode.global(() => Transaction.forceNew(async () => { await ot.save(); }));
        } catch (e) {
            ctx.logError(ot, e);
        }
    }

    async function abandon(ctx: TokenSyncContext, ot: OfficeTemplateEntity, r: SyncResult): Promise<void> {
        switch (r) {
            case "SkipEntity": TokenSyncUtils.skipEntity(ctx, ot); return;
            case "DeleteEntity": await deleteTemplate(ctx, ot); return;
            case "RegenerateEntity": await regenerateTemplate(ctx, ot); return;
            default: throw new Error(`Unexpected ${r}`);
        }
    }

    /**
     * Signum's `wt.ProcessOpenXmlPackage(...)` block: parse the stored document, repair every token in
     * it, and — only if something changed — print the tree back out as literal template text.
     *
     * Answers whether the bytes were rewritten. The template is NOT saved here; the caller does that once
     * for all three passes.
     */
    async function synchronizeDocument(
        ctx: TokenSyncContext,
        ot: OfficeTemplateEntity,
        queryName: ReturnType<typeof QueryLogic.tryToQueryName>,
        modelType: OfficeModelType | undefined,
    ): Promise<boolean> {
        const file = ot.template;
        if (file?.binaryFile == null || file.binaryFile.length === 0)
            return false;

        const sc = new TemplateSynchronizationContext(ot, ctx, new StringDistance(), queryName, modelType);

        const package_ = OxmlPackage.load(file.binaryFile);
        const parser = new OfficeTemplateParser(package_, ot, queryName, modelType, prepareSpreadsheet);
        parser.parseDocument();
        parser.createNodes();
        parser.assertClean();

        // Eager on BOTH walks, as the renderer's is: each node REPLACES itself in the tree, so the work
        // list has to be taken first.
        //
        // This reaches only the TOP-LEVEL nodes — a block container's body was moved into a BlockNode
        // that is not its child in the tree — so a container recursing is what covers the rest, and is
        // where the variable scoping lives. See BaseNode.synchronize.
        for (const root of package_.allRootElements)
            for (const node of root.descendantsOfType(BaseNode))
                await node.synchronize(sc);

        if (!sc.hasChanges)
            return false;

        for (const root of package_.allRootElements) {
            const variables = new ScopedDictionary<ValueProviderBase>(undefined);
            for (const node of root.descendantsOfType(BaseNode))
                node.renderTemplate(variables);
        }

        // A FileEntity is IMMUTABLE, and this is one of the three places Signum lifts that per instance
        // (`file.AllowChange = true`) rather than making a new row: the document is the SAME file with
        // its tokens repaired, and a new row would leave the old one behind for every template that
        // shares it. The hash follows the bytes in FileLogic's own preSaving.
        file.allowChange = true;
        file.binaryFile = package_.save();
        return true;
    }

    /** Signum's DeleteWordTemplateAndFile: the document goes with the template. */
    async function deleteTemplate(ctx: TokenSyncContext, ot: OfficeTemplateEntity): Promise<void> {
        if (ctx.mode === "Record")
            ctx.addUserAssetAction(ot, "Delete");
        else
            await ExecutionMode.global(() => Transaction.forceNew(async () => {
                const file = ot.template;
                await ot.delete();
                await file.delete();
            }));
    }

    function sameBytes(a: Uint8Array | null | undefined, b: Uint8Array | null | undefined): boolean {
        if (a == null || b == null)
            return a == b;
        return a.length === b.length && a.every((x, i) => x === b[i]);
    }

    /**
     * Signum's RegenerateWordTemplateAndFile: the model's default DOCUMENT replaces this template's file;
     * the template's other fields stay.
     */
    async function regenerateTemplate(ctx: TokenSyncContext, ot: OfficeTemplateEntity): Promise<void> {
        if (ctx.mode === "Record") {
            ctx.addUserAssetAction(ot, "Regenerate");
            return;
        }

        const model = ot.model;
        if (model == null || !OfficeModelLogic.hasDefaultTemplateConstructor(model))
            return;

        const fresh = await OfficeModelLogic.createDefaultTemplateInternal(model);
        const file = ot.template;
        const newFile = fresh.template;
        // The file is immutable: an unchanged one is kept, a changed one is saved as a new file.
        if (file?.fileName !== newFile.fileName || !sameBytes(file.binaryFile, newFile.binaryFile))
            ot.template = newFile;

        if (!ot.isDirty())
            return;

        await ExecutionMode.global(() => Transaction.forceNew(() => ot.save()));
    }
}
