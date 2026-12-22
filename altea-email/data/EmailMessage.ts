import { init, MAX_SIZE } from "@altea/altea/data/reflection";
import { Entity } from "@altea/altea/data/entity";
import { Lite } from "@altea/altea/data/lite";
import { entity, part, implementedByAll, backReference, column, format, quoted } from "@altea/altea/data/decorators";
import {
    stringLengthValidator, validate, noRepeatValidator, countIsValidator, ComparisonType, StateValidator,
} from "@altea/altea/data/validators";
import { Temporal, type int, toInt, type uuid } from "@altea/altea/data/basics";
import { Clock } from "@altea/altea/data/utils/clock";
import { msg } from "@altea/altea/data/utils/localization";
import { BigStringEmbedded } from "@altea/altea/data/bigString";
import { ExceptionEntity } from "@altea/altea/data/exception";
import type { ExecuteSymbol, DeleteSymbol, ConstructSymbol, From } from "@altea/altea/data/operations";
import { FilePathEmbedded } from "@altea/altea-files/data/Files";
import { EmailRecipientBaseEntity, EmailFromEmbedded, EmailMessageMessage } from "./Email";
import { EmailAttachmentType, EmailTemplateEntity } from "./EmailTemplate";
import { EmailSenderConfigurationEntity } from "./EmailSenderConfiguration";
import { Enum } from "@altea/altea/data/enum";

// Port of Signum.Mailing's EmailMessage.cs — the PRODUCED message: what was rendered, to whom, in which
// state, and (once sent) by which sender configuration.
//
// altea divergences, documented inline:
//  - `MList<EmailRecipientEmbedded> Recipients` / `MList<EmailAttachmentEmbedded> Attachments` become this
//    owner's `@part` ROWS (the recipient row reuses the shared EmailRecipientBaseEntity — see Email.ts).
//  - `CalculateHash` uses SHA-1 in Signum; the hash is only a de-duplication key, and the isomorphic layer
//    has no crypto, so the SERVER fills `bodyHash` on save (EmailLogic's PreSaving hook) and this entity
//    only exposes the string that gets hashed.
//  - `ProcessIdentifier` stays (the async sender claims a batch with it), `UniqueIdentifier` too.

// Signum's EmailMessageState.
export enum EmailMessageState {
    /** Freshly constructed, never saved. Signum marks it `[Ignore]`; the `markAsNotMapped` below is
     *  altea's spelling of the same thing. */
    Created,
    Draft,
    ReadyToSend,
    /** Claimed by one async-sender pass (its processIdentifier is set). */
    RecruitedForSending,
    Sent,
    SentException,
    ReceptionNotified,
    Received,
    /** Too old to be worth sending (EmailConfiguration.avoidSendingEmailsOlderThan). */
    Outdated,
}
Enum.markAsNotMapped(EmailMessageState, EmailMessageState.Created);

// Signum's `MList<EmailRecipientEmbedded> Recipients`, as this owner's @part row (see Email.ts).
@part
export class EmailMessageEntity_Recipient extends EmailRecipientBaseEntity {
    @backReference emailMessage: Lite<EmailMessageEntity>;
}

// Signum's EmailAttachmentEmbedded, as this owner's @part row.
@part
export class EmailMessageEntity_Attachment extends Entity {
    @backReference emailMessage: Lite<EmailMessageEntity>;
    // No `@rowOrder`: Signum does not mark `EmailMessageEntity.Attachments` [PreserveOrder], so its
    // table has no Order column — unlike `EmailTemplateEntity.Attachments`, which IS ordered.

    type: EmailAttachmentType;

    /** The file itself, in the EmailFileType.Attachment store. */
    file: FilePathEmbedded;

    /** The `cid:` a LinkedResource is referenced by from the HTML body. */
    @stringLengthValidator({ min: 1, max: 300 })
    contentId: string;

    /** Signum's Similar — two attachments are "the same one" if the content id or the file name matches. */
    similar(other: EmailMessageEntity_Attachment): boolean {
        return this.contentId === other.contentId || this.file?.fileName === other.file?.fileName;
    }

    toString(): string {
        return this.file?.toString() ?? "";
    }
}

// Signum's EmailMessageEntity.
@entity("Main", "Transactional")
@validate<EmailMessageEntity>((m, fi) => emailMessageStates.validate(m, fi))
export class EmailMessageEntity extends Entity {
    /** Signum's [CountIsValidator(ComparisonType.GreaterThan, 0)] — a message with no recipients cannot be
     *  sent. GreaterThan 0 also makes the recipients line MANDATORY in the editor. */
    @countIsValidator(ComparisonType.GreaterThan, 0)
    recipients: EmailMessageEntity_Recipient[];

    /** The entity this message is ABOUT (the quick-link "emails of this order" reads it). */
    @implementedByAll
    target: Lite<Entity> | null;

    from: EmailFromEmbedded;

    template: Lite<EmailTemplateEntity> | null;

    @format("G")
    creationDate: Temporal.PlainDateTime = Clock.now;

    @format("G")
    sent: Temporal.PlainDateTime | null;

    sentBy: Lite<EmailSenderConfigurationEntity> | null;

    @format("G")
    receptionNotified: Temporal.PlainDateTime | null;

    /** Unbounded (Signum's `[DbType(Size = int.MaxValue)]`), and allowed to keep leading/trailing spaces.
     *  The validator states no `max`, so the size is said outright — without it the column would take the
     *  per-provider default of 200. */
    @column({ size: MAX_SIZE })
    @stringLengthValidator({ multiLine: true })
    subject: string | null;

    /** The rendered body. A BigStringEmbedded: one unbounded nullable text column behind an embedded. */
    body: BigStringEmbedded;

    /** A de-duplication key over subject + body, filled server-side on save (see the header). */
    @stringLengthValidator({ min: 1, max: 150 })
    bodyHash: string | null;

    isBodyHtml: boolean;

    /** Set when a send attempt threw; goes with state SentException. */
    exception: Lite<ExceptionEntity> | null;

    state: EmailMessageState;

    /** Signum's UniqueIdentifier — a stable id the reception side matches a reply against. */
    uniqueIdentifier: uuid | null;

    editableMessage: boolean = true;

    /** Which async-sender pass claimed this message (see AsyncEmailSender.recruitQueuedItems). */
    processIdentifier: uuid | null;

    // Signum's `int SendRetries` starts at 0; without it a message built from a template fails "is not set".
    sendRetries: int = toInt(0);

    attachments: EmailMessageEntity_Attachment[];

    /** What `bodyHash` is computed over (Signum's CalculateHash input). */
    hashSource(): string {
        return `${this.subject ?? ""}${this.body?.text ?? ""}`.replace(/^[\r\n ]+|[\r\n ]+$/g, "");
    }

    @quoted
    toString(): string {
        return this.subject!;
    }
}

export const emailMessageStates = new StateValidator(EmailMessageEntity,
    q(m => m.state),                              "exception", "sent", "receptionNotified")
    .add(EmailMessageState.Created,             false,       false,  false              )
    .add(EmailMessageState.Draft,               false,       false,  false              )
    .add(EmailMessageState.ReadyToSend,         false,       false,  false              )
    .add(EmailMessageState.RecruitedForSending, false,       false,  false              )
    .add(EmailMessageState.Sent,                false,       true,   false              )
    .add(EmailMessageState.SentException,       true,        null,   false              )
    .add(EmailMessageState.ReceptionNotified,   true,        true,   true               )
    .add(EmailMessageState.Received,            false,       false,  false              )
    .add(EmailMessageState.Outdated,            false,       false,  false              );

export namespace EmailMessageOperation {
    export const Save: ExecuteSymbol<EmailMessageEntity> = init();
    export const ReadyToSend: ExecuteSymbol<EmailMessageEntity> = init();
    export const Send: ExecuteSymbol<EmailMessageEntity> = init();
    export const ReSend: ConstructSymbol<EmailMessageEntity, From<EmailMessageEntity>> = init();
    export const CreateMail: ConstructSymbol<EmailMessageEntity> = init();
    export const CreateEmailFromTemplate: ConstructSymbol<EmailMessageEntity, From<EmailTemplateEntity>> = init();
    export const Delete: DeleteSymbol<EmailMessageEntity> = init();
}

export const EmailMessageViewMessage = {
    Body: msg(),
    Preview: msg(),
};

// Re-exported so a consumer needs only this module for the message side of the model.
export { EmailFromEmbedded, EmailMessageMessage } from "./Email";
