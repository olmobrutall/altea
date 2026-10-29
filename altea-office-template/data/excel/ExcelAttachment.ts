import { setDefaultDatabaseSchema } from "@altea/altea/data/reflection";
import { Entity } from "@altea/altea/data/entity";
import { Lite } from "@altea/altea/data/lite";
import { part, implementedByAll, quoted } from "@altea/altea/data/decorators";
import { stringLengthValidator, fileNameValidator } from "@altea/altea/data/validators";
import { UserQueryEntity } from "@altea/altea-user-queries/data/UserQuery";
import type { IAttachmentGeneratorEntity } from "@altea/altea-email/data/EmailTemplate";

// Port of Signum.Excel's ExcelAttachmentEntity.cs — see port/OfficeTemplate.md.
//
// A UserQuery exported to .xlsx as an email attachment. `fileName` and `title` are text templates, printed
// against the message's entity when the message is generated.

@part
export class ExcelAttachmentEntity extends Entity implements IAttachmentGeneratorEntity {
    @stringLengthValidator({ min: 3, max: 100 })
    @fileNameValidator({ allowPaths: true })
    fileName: string;

    @stringLengthValidator({ min: 3, max: 300 })
    title: string | null;

    userQuery: Lite<UserQueryEntity>;

    /** The entity "[CurrentEntity]" means in the query's filters, instead of the message's own. */
    @implementedByAll
    related: Lite<Entity> | null;

    @quoted
    override toString(): string {
        return this.fileName;
    }
}

setDefaultDatabaseSchema("excel");
