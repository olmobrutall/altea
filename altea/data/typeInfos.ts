// The wire shape of GET /api/reflection/typeInfos: every type the current role may read, with its fields'
// TYPES — what `/api/reflection/metadata` leaves out because the browser has them compiled in
// (TypeInfo / FieldInfo, stamped by the quote-transformer). A client WITHOUT the application's compiled
// classes — altea-cli — reads this instead: to describe a type, to format a value by its field's type, to
// parse what a user types into a field.
//
// Plain JSON, no entities: no reader of this needs the Serializer, and a generic client could not use it.

/**
 * The version of the API surface a generic client depends on — this document, the query-token one, the
 * `includeTokens` result and the operation argument metadata. `major.minor`:
 *
 *  - MINOR when something is ADDED that an older client can ignore (a field, an optional parameter);
 *  - MAJOR when something an older client relies on CHANGES or DISAPPEARS.
 *
 * It is NOT the framework's package version: a release that touches none of that surface leaves it alone,
 * so a client does not warn after every framework update.
 */
export const ALTEA_API_VERSION = "1.0";

/** What a type is, as a client needs to tell them apart. */
export type TypeInfoKind = "Entity" | "Part" | "Embedded" | "Model" | "RowModel" | "Enum";

export interface TypeInfosJson {
    /** Says what the application is, so a client can tell altea from anything else answering this URL. */
    framework: "altea";
    apiVersion: string;
    culture: string;
    /** By CLEAN name — the `$type` on the wire and the key of a query (`Invoice`, `Inbox` for `InboxRowModel`). */
    types: Record<string, TypeInfoJson>;
}

export interface TypeInfoJson {
    kind: TypeInfoKind;
    niceName: string;
    nicePluralName?: string;
    /** Whether a query is registered for this type and visible to the role. */
    hasQuery?: true;
    /**
     * kind === "Enum". The VALUE is needed: a query result carries an enum as its value (ordinal), while
     * a person types its name.
     */
    enumValues?: EnumValueJson[];
    /** Entity / Part / Embedded / Model / RowModel. Absent for an enum. */
    fields?: Record<string, FieldInfoJson>;
    /**
     * The operations the role may run ON this type, by key (`OrderOperation.Ship`), INHERITED ones included
     * (an operation registered on `Entity` applies to every entity). For a ConstructFrom this is the SOURCE
     * type, as in the browser.
     */
    operations?: Record<string, OperationInfoJson>;
}

export type OperationTypeJson = "Execute" | "Delete" | "Constructor" | "ConstructorFrom" | "ConstructorFromMany";

export interface OperationInfoJson {
    niceName: string;
    operationType: OperationTypeJson;
    /** The type that declares it, when not this one (clean name). */
    inheritedFrom?: string;
    canBeNew?: boolean;
    canBeModified?: boolean;
    resultIsSaved?: boolean;
    hasCanExecute?: boolean;
    hasStates?: boolean;
    /** The types of its extra arguments, when it declares them (found by type: see server/operationArgs). */
    args?: TypeReferenceJson[];
}

export interface EnumValueJson {
    name: string;
    value: number | string;
    niceName: string;
}

export interface FieldInfoJson {
    niceName: string;
    type: TypeReferenceJson;
    /** Only a STATIC `@isReadOnly`; a rule that depends on the entity cannot be answered without one. */
    isReadOnly?: true;
    /** The .NET-style format string (`N2`, `d`, `Password`), as the browser's cell formatters read it. */
    format?: string;
    unit?: string;
    isMultiline?: true;
    /** From `@telephoneValidator` / `@multipleTelephoneValidator`. */
    isPhone?: true;
    /** From `@emailValidator`. */
    isEmail?: true;
    maxLength?: number;
}

export interface TypeReferenceJson {
    /**
     * A referenced class or enum: its CLEAN name (`Customer`, `OrderState`). A value: altea's value type
     * name — `String`, `Number`, `Boolean`, `Decimal`, `BigInt`, `Guid`, `Blob`, `PlainDate`,
     * `PlainDateTime`, `PlainTime`, `Duration`, `Instant`, `ZonedDateTime`.
     */
    name: string;
    /** The precise value alias: `Number` + `int` / `long` / `float`, `Guid` + `uuid7`, … */
    subType?: string;
    isEnum?: true;
    isLite?: true;
    isCollection?: true;
    isEmbedded?: true;
    isNullable?: true;
    /** A polymorphic reference: the concrete types (clean names), or "[ALL]" for `@implementedByAll`. */
    implementations?: string[] | "[ALL]";
}
