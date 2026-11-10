import { init, setDefaultDatabaseSchema, renameSymbolContainer } from "@altea/altea/data/reflection";
import { setDefaultTypeDescription } from "@altea/altea/data/registration";
import { Entity } from "@altea/altea/data/entity";
import { Lite } from "@altea/altea/data/lite";
import {
    entity, part, primaryKey, implementedByAll, uniqueIndex, backReference, rowOrder, quoted, legacyTableName,
    legacyClassName, legacyColumnName, bindParent, legacyOnly
} from "@altea/altea/data/decorators";
import { stringLengthValidator, validate, ValidationMessage, hasInvalidFileNameChars as hasInvalidFileNameCharsFor } from "@altea/altea/data/validators";
import { type int } from "@altea/altea/data/basics";
import { msg } from "@altea/altea/data/utils/localization";
import { Symbol } from "@altea/altea/data/symbol";
import { QueryEntity } from "@altea/altea/data/queryEntity";
import { CultureInfoEntity } from "@altea/altea/data/cultureInfoEntity";
import { OrderType, DashboardBehaviour } from "@altea/altea/data/dynamicQueries";
import type { ExecuteSymbol, DeleteSymbol, ConstructSymbol, From } from "@altea/altea/data/operations";
import { PermissionSymbol } from "@altea/altea/data/permissionSymbol";
import { FileEntity } from "@altea/altea-files/data/Files";
import { QueryTokenEmbedded, QueryFilterBaseEntity, PinnedQueryFilterEmbedded } from "@altea/altea-user-assets/data/Queries";
import type { IUserAssetEntity } from "@altea/altea-user-assets/data/UserAssets";
import { ModelConverterSymbol, TemplateApplicableEval, type IContainsQuery } from "@altea/altea-templating/data/Templating";
import type { IAttachmentGeneratorEntity } from "@altea/altea-email/data/EmailTemplate";
import { mixin } from "@altea/altea/data/mixinDeclarations";
import { CodeSyncMixin } from "@altea/altea-user-assets/data/AssetSync";

// Port of Signum.Word's WordTemplate.cs + SystemWordTemplate.cs + WordAttachmentEntity.cs — see
// port/OfficeTemplate.md.
//
// The AUTHORED side of the module: which document is the template, which query rows / model drive it, and
// how the produced file is named and post-processed.
//
// **`Word*` is `Office*` throughout**, because the same engine templates .docx, .pptx AND .xlsx — the
// parser dispatches on the OOXML namespace of each paragraph, not on the file type. Everything else keeps
// Signum's names and member order, so the two stay diffable: when re-applying a Signum change, read
// `Word` for `Office`.
//
// `template` is a FileEntity REFERENCE, so the column is `Template_ID` into `files.file`. A FULL reference
// rather than a lite, because every reader needs the bytes and the file LINES cannot bind a lite — which
// brings the SUPERSEDED-FILE dance with it: a FileEntity is IMMUTABLE, so replacing a template's document
// makes a new row and the Save operation must delete the old one (see OfficeTemplateLogic).
//
// `toXml` / `fromXml` / `parseData` / `isApplicable` are SERVER-side: they live in OfficeTemplateXml.ts and
// OfficeTemplateLogic.ts.

// ---- enums ---------------------------------------------------------------------------------------------

/**
 * Where the "create report" menu offers a template.
 *
 * A BIT FLAG set, and deliberately NOT an altea reflected enum: altea's reflected enums travel as their
 * member NAME, which cannot express a combination. Signum marks it `[InTypeScript(true)]` and never stores
 * it on an entity — it is registration-time client configuration — so a plain numeric TS enum is both
 * faithful and the only representation that can be OR-ed.
 */
export enum OfficeTemplateVisibleOn {
    Single = 1,
    Multiple = 2,
    Query = 4,
}

// ---- symbols -------------------------------------------------------------------------------------------

/**
 * A registered mutation applied to the OPENED package after the nodes render but before it is saved
 * Use it to stamp a watermark,
 * swap an image, drop a section.
 */
@entity("SystemString", "Master", { lowPopulation: true })
@legacyClassName("WordTransformerSymbol")
export class OfficeTransformerSymbol extends Symbol {
}

/**
 * A registered conversion applied to the SAVED bytes (
 * `Func<WordContext, byte[], byte[]>`). Use it to render the document to PDF through an external tool.
 */
@entity("SystemString", "Master", { lowPopulation: true })
@legacyClassName("WordConverterSymbol")
export class OfficeConverterSymbol extends Symbol {
}

// ---- OfficeModel ---------------------------------------------------------------------------------------

/**
 * The registry row for a code-declared model that supplies a template's data.
 * One row per registered OfficeModel subclass, keyed by its class name — the exact shape
 * @altea/altea-email's EmailModelEntity uses, and synchronised the same way.
 */
@entity("SystemString", "Master")
@legacyClassName("WordModelEntity")
export class OfficeModelEntity extends Entity {
    @uniqueIndex
    @stringLengthValidator({ max: 200 })
    className: string;

    @quoted
    toString(): string {
        return this.className;
    }
}

// ---- OfficeTemplate rows -------------------------------------------------------------------------------

// The shared filter row with this owner's back reference.
@part
// The row id IDENTIFIES the element in
// the XML" — so the id is written per row on export and MATCHED on import, which is what lets a row keep
// its identity across databases (see UserAssetsImporter.syncRows).
@primaryKey("uuid")
export class OfficeTemplateEntity_Filter extends QueryFilterBaseEntity {
    @backReference officeTemplate: Lite<OfficeTemplateEntity>;

    // Signum's template filter is the full QueryFilterEmbedded, pinned members included, though nothing
    // pins a template filter: the columns are kept (and preserved) for a database shared with Signum.
    @legacyOnly pinned: PinnedQueryFilterEmbedded | null = null;
    @legacyOnly dashboardBehaviour: DashboardBehaviour | null = null;
}

@part
export class OfficeTemplateEntity_Order extends Entity {
    @backReference officeTemplate: Lite<OfficeTemplateEntity>;
    @legacyColumnName("Order")
    @rowOrder rowOrder: int;

    token: QueryTokenEmbedded;
    orderType: OrderType;
}

// ---- OfficeTemplate ------------------------------------------------------------------------------------

@primaryKey("uuid")
@entity("Main", "Master")
@legacyClassName("WordTemplateEntity")
@mixin(() => [CodeSyncMixin])
export class OfficeTemplateEntity extends Entity implements IUserAssetEntity, IContainsQuery {
    @uniqueIndex
    @stringLengthValidator({ min: 3, max: 200 })
    name: string;

    query: QueryEntity | null;

    model: OfficeModelEntity | null;

    /** The culture this template renders in. */
    culture: Lite<CultureInfoEntity>;

    groupResults: boolean;

    filters: OfficeTemplateEntity_Filter[];

    @validate<OfficeTemplateEntity>(t => t.orders.length > 0 && t.query == null
        ? ValidationMessage._0IsNotSet.niceToString("{0}") : null)
    orders: OfficeTemplateEntity_Order[];

    /** A stored script, compiled by @altea/altea-eval. */
    @bindParent
    applicable: TemplateApplicableEval | null;

    /** Render this template with row-level/type auth OFF (a system report
     *  must be able to read rows the triggering user cannot). */
    disableAuthorization: boolean;

    /** The template document itself: a .docx / .pptx / .xlsx. */
    @validate<OfficeTemplateEntity>(t => officeTemplateValidations.template?.(t) ?? null)
    template: FileEntity;

    /** The name given to the RENDERED file. Itself a text template ("Order @[Entity.Id].docx"). */
    @stringLengthValidator({ min: 3, max: 250 })
    @validate<OfficeTemplateEntity>(t => hasInvalidFileNameChars(t.fileName)
        ? OfficeTemplateMessage.TheFileNameContainsInvalidCharacters.niceToString()
        : officeTemplateValidations.fileName?.(t) ?? null)
    fileName: string;

    // The Word→Office rename reaches the COLUMNS too, and a database can only see it as a rename — the
    // same call `@legacyTableName` makes three lines up. `@legacyColumnName` is the field-level sibling:
    // altea's name in the model and in normal mode, Signum's in a legacy database.
    @legacyColumnName("WordTransformerID")
    officeTransformer: OfficeTransformerSymbol | null;

    @legacyColumnName("WordConverterID")
    officeConverter: OfficeConverterSymbol | null;

    @quoted
    toString(): string {
        return this.name;
    }
}

/**
 * Attaches a rendered Office report to an @altea/altea-email message.
 *
 * Shaped exactly like altea-email's FileTokenAttachmentEntity: a plain `Part` implementing the marker
 * interface, with NO back reference — it is reached through `EmailTemplateEntity_Attachment.attachment`,
 * a polymorphic `@valueField`. @altea/altea-email cannot list this type in that field's `@implementedBy`
 * (it would depend on this package, and this package already depends on it), so OfficeAttachmentLogic
 * WIDENS the field with `decorateField(…, implementedBy(…))` at start-up instead — the extension point altea-email's
 * own comment on IAttachmentGeneratorEntity points at.
 */
@part
@legacyClassName("WordAttachmentEntity")
export class OfficeAttachmentEntity extends Entity implements IAttachmentGeneratorEntity {
    /** Overrides the template's own fileName when set. A text template, like OfficeTemplateEntity.fileName. */
    @stringLengthValidator({ min: 3, max: 100 })
    @validate<OfficeAttachmentEntity>(a => hasInvalidFileNameChars(a.fileName)
        ? OfficeTemplateMessage.TheFileNameContainsInvalidCharacters.niceToString() : null)
    fileName: string | null;

    @legacyColumnName("WordTemplateID")
    officeTemplate: Lite<OfficeTemplateEntity>;

    /** Render the report for a DIFFERENT entity than the message's own. */
    @implementedByAll
    overrideModel: Lite<Entity> | null;

    /** How to get from the message's entity to `overrideModel`'s type — @altea/altea-templating's registry. */
    modelConverter: ModelConverterSymbol | null;

    @quoted
    toString(): string {
        return this.officeTemplate.toString();
    }
}

/**
 * The SERVER-side halves of the two property validations on this entity (`validateTemplate` /
 * `ValidateFileName`), installed by OfficeTemplateLogic.start. Both need server-only machinery — opening
 * the OOXML package, resolving query tokens — that cannot live in the isomorphic data layer, and the
 * template one is ASYNC, which the core validator contract now allows.
 *
 * Unset on the client, so the live editor validates everything else and learns about these on save.
 */
export const officeTemplateValidations: {
    template?: (t: OfficeTemplateEntity) => Promise<string | null>;
    fileName?: (t: OfficeTemplateEntity) => string | null;
} = {};

// Both fileName fields are TEMPLATES ("Order @[Entity.Id].docx", "@[Date:yyyy-MM-dd]"), so only invalid PATH
// characters are refused — Signum's FileNameValidator(allowPaths: true). The rendered name is sanitized
// separately (replaceInvalidFileNameChars in the renderer / attachment logic).
function hasInvalidFileNameChars(fileName: string | null): boolean {
    return hasInvalidFileNameCharsFor(fileName, true);
}

// ---- operations / permissions / messages ---------------------------------------------------------------

export namespace OfficeTemplateOperation {
    export const Save: ExecuteSymbol<OfficeTemplateEntity> = init();
    export const Delete: DeleteSymbol<OfficeTemplateEntity> = init();
    /** Renders the template for the entity it is executed on and returns the produced file. */
    export const CreateOfficeReport: ExecuteSymbol<OfficeTemplateEntity> = init();
    export const CreateOfficeTemplateFromOfficeModel: ConstructSymbol<OfficeTemplateEntity, From<OfficeModelEntity>> = init();
}

export namespace OfficeTemplatePermission {
    export const GenerateReport: PermissionSymbol = init();
}

/**
 * Spell this module the way Signum.Word does, for an application pointed at a database a
 * Signum one generated — the symbol-key half of the `@legacyTableName` / `@legacyColumnName` this file
 * already carries. Called by the app, which is the only thing that knows which database it is pointed
 * at; the MAPPING lives here, because what these were called in Signum is the module's own knowledge.
 *
 * The rename reaches the MEMBERS too, not just the containers: Word became Office in both.
 *
 * Must run before anything reads a symbol by key, and on BOTH TIERS — so the app calls it from its
 * shared entity-overrides module (see `renameSymbolContainer`).
 */
export function useLegacyWordNames(): void {
    // (The TYPES need nothing here: each declares Signum's CLASS name with `@legacyClassName`, from which
    // its clean name and its table name follow — and all three are read only in legacy mode, so the
    // declaration can live on the class instead of in this call.)

    // The SYMBOLS.
    renameSymbolContainer(OfficeTemplateOperation, "WordTemplateOperation", {
        CreateOfficeReport: "CreateWordReport",
        CreateOfficeTemplateFromOfficeModel: "CreateWordTemplateFromWordModel",
    });
    renameSymbolContainer(OfficeTemplatePermission, "WordTemplatePermission");

    // The DISPLAY names Signum's users know (searches, "Create new …"); a loaded translation still wins.
    setDefaultTypeDescription(OfficeTemplateEntity.name, { description: "Word template", pluralDescription: "Word templates" });
    setDefaultTypeDescription(OfficeModelEntity.name, { description: "Word model", pluralDescription: "Word models" });
}

export const OfficeTemplateMessage = {
    ModelShouldBeSetToUseModel0: msg("Model should be set to use model {0}"),
    Type0DoesNotHaveAPropertyWithName1: msg("Type {0} does not have a property with name {1}"),
    ChooseAReportTemplate: msg("Choose a report template"),
    _01RequiresExtraParameters: msg("{0} {1} requires extra parameters"),
    SelectTheSourceOfDataForYourTableOrChart: msg("Select the source of data for your table or chart"),
    WriteThisKeyAsTileInTheAlternativeTextOfYourTableOrChart: msg("Write this key as Title in the 'Alternative text' of your table or chart"),
    NoDefaultTemplateDefined: msg("No default template defined"),
    OfficeReport: msg("Office report"),
    TheFileNameContainsInvalidCharacters: msg("The file name contains invalid characters"),
};

// The database schema this package's tables live in — the counterpart of Signum's
// `[assembly: AssemblySchemaName("word")]`. FOLDER-scoped, so it covers every type declared
// beside it; the name is logical and gets dialect-mapped (schemaForType), so Postgres sees it snaked.
setDefaultDatabaseSchema("word");
