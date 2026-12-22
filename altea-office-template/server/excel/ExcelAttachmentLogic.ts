import "@altea/altea/server/dynamicQuery/fluentIncludeQuery";
import type { SchemaBuilder } from "@altea/altea/server/schema";
import type { Entity } from "@altea/altea/data/entity";
import { implementedBy } from "@altea/altea/data/decorators";
import { getTypeInfo } from "@altea/altea/data/reflection";
import { CultureInfo } from "@altea/altea/data/utils/cultureInfo";
import { TextTemplateParser } from "@altea/altea-templating/server/TextTemplateParser";
import { TextTemplateParameters, type BlockNode } from "@altea/altea-templating/server/TextTemplateParser.Nodes";
import { EmailTemplateLogic, type GenerateAttachmentContext } from "@altea/altea-email/server/EmailTemplateLogic";
import { registerAttachmentXml } from "@altea/altea-email/server/EmailTemplateXml";
import {
    EmailAttachmentType, EmailTemplateEntity_Attachment,
} from "@altea/altea-email/data/EmailTemplate";
import { A, str } from "@altea/altea-user-assets/server/XmlUtils";
import { CurrentEntityConverter } from "@altea/altea-user-assets/data/FilterValueConverters/CurrentEntityConverter";
import { UserQueryEntity } from "@altea/altea-user-queries/data/UserQuery";
import { toQueryRequest } from "@altea/altea-user-queries/server/UserQueryRequest";
import { ExcelAttachmentEntity } from "../../data/excel/ExcelAttachment";
import { PlainExcelLogic } from "./PlainExcelLogic";

// Port of Signum.Excel's ExcelAttachmentLogic.cs — see port/OfficeTemplate.md.
//
// altea divergences:
//  - the template attachment field is WIDENED here (`decorateField(…, implementedBy(…))`, ADDING to the types
//    it already has, so the order against OfficeAttachmentLogic's widening does not matter), the way
//    OfficeAttachmentLogic does for its own attachment; in Signum the application lists the type.
//  - the XML pair Signum puts on the entity is registered with altea-email's attachment XML instead.
//  - the parsed fileName / title templates are memoised in WeakMaps, where Signum caches them in
//    `[Ignore]` fields on the entity; Signum's save-time parse of both (StaticPropertyValidation) is not
//    wired, as for OfficeAttachment: a bad template fails on the generate path with the same message.

const fileNameNodes = new WeakMap<ExcelAttachmentEntity, BlockNode>();
const titleNodes = new WeakMap<ExcelAttachmentEntity, BlockNode>();

export namespace ExcelAttachmentLogic {

    export function start(sb: SchemaBuilder): void {
        if (sb.alreadyDefined(start))
            return;

        sb.include(ExcelAttachmentEntity).withQuery();

        const declared = getTypeInfo(EmailTemplateEntity_Attachment)?.fields["attachment"]?.implementations;
        const before = declared?.kind === "implementedBy" ? declared.types : () => [];
        EmailTemplateEntity_Attachment.decorateField(q(e => e.attachment),
            implementedBy(() => [...new Set([...before(), ExcelAttachmentEntity])]));

        EmailTemplateLogic.registerFillAttachmentTokens<ExcelAttachmentEntity>(ExcelAttachmentEntity, (a, ctx) => {
            if (a.fileName != null)
                TextTemplateParser.parse(a.fileName, ctx.queryName, ctx.modelType).fillQueryTokens(ctx.queryTokens);

            if (a.title != null)
                TextTemplateParser.parse(a.title, ctx.queryName, ctx.modelType).fillQueryTokens(ctx.queryTokens);
        });

        EmailTemplateLogic.registerGenerateAttachment<ExcelAttachmentEntity>(ExcelAttachmentEntity, async (a, ctx) => {
            const finalEntity: Entity | null = a.related != null
                ? await a.related.retrieve()
                : ctx.entity ?? (ctx.model?.untypedEntity as Entity | null | undefined) ?? null;

            const userQuery = await a.userQuery.retrieve();

            return await CurrentEntityConverter.withCurrentEntity(finalEntity, () =>
                CultureInfo.withCultures(ctx.culture, async () => {
                    const request = toQueryRequest(userQuery, /* ignoreHidden */ true);

                    const title = a.title == null ? "" : templateString(titleNodes, a, a.title, ctx);
                    const fileName = replaceInvalidFileNameChars(templateString(fileNameNodes, a, a.fileName, ctx));

                    const bytes = await PlainExcelLogic.executePlainExcel(request, title);

                    return [{ fileName, bytes, contentId: "", type: EmailAttachmentType.Attachment }];
                }));
        });

        registerAttachmentXml<ExcelAttachmentEntity>({
            elementName: "ExcelAttachment",
            type: ExcelAttachmentEntity,
            create: () => ExcelAttachmentEntity.create({}),
            toXml: async (a, ctx) => ({
                [A + "FileName"]: a.fileName,
                ...(a.title != null ? { [A + "Title"]: a.title } : {}),
                [A + "UserQuery"]: ctx.include(await ctx.retrieveLite(a.userQuery)),
                ...(a.related != null ? { [A + "Related"]: a.related.key() } : {}),
            }),
            fromXml: (a, x, ctx) => {
                a.fileName = str(x[A + "FileName"])!;
                a.title = str(x[A + "Title"]) ?? null;
                a.userQuery = (ctx.getEntity(str(x[A + "UserQuery"])!) as UserQueryEntity).toLite();
                const related = str(x[A + "Related"]);
                a.related = related == null ? null : ctx.parseLite(related, "(ExcelAttachment).related") ?? null;
            },
        });
    }
}

function templateString(cache: WeakMap<ExcelAttachmentEntity, BlockNode>, attachment: ExcelAttachmentEntity,
    text: string, ctx: GenerateAttachmentContext): string {
    let block = cache.get(attachment);
    if (block == undefined) {
        block = TextTemplateParser.parse(text, ctx.queryContext?.queryName, ctx.modelType);
        cache.set(attachment, block);
    }

    const p = new TextTemplateParameters(ctx.entity, ctx.culture, ctx.queryContext);
    p.model = ctx.model ?? undefined;
    return block.print(p);
}

/** Signum's `FileNameValidatorAttribute.ReplaceInvalidChars`. */
export function replaceInvalidFileNameChars(fileName: string): string {
    return fileName.replace(/[\x00-\x1F<>:"/\\|?*]/g, "_");
}
