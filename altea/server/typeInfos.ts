// Builds GET /api/reflection/typeInfos (data/typeInfos.ts) from the role-filtered metadata blob plus each
// type's compiled TypeInfo / FieldInfo.
//
// The blob decides WHAT is shown: a type is in it exactly when the role may read it, and a member whose
// route says `propertyAllowed: None` is hidden. TypeInfo / FieldInfo say what each member IS. So nothing
// here has an authorization rule of its own; it inherits the blob's, whichever auth module produced it.

import type { MetadataBlobWire, TypeMetadataWire } from "../data/metadata";
import {
    ALTEA_API_VERSION, type TypeInfosJson, type TypeInfoJson, type TypeInfoKind, type FieldInfoJson,
    type TypeReferenceJson, type EnumValueJson, type OperationInfoJson,
} from "../data/typeInfos";
import { getRegisteredTypes, getRegisteredEnums, cleanTypeName, enumNameOf } from "../data/registration";
import { tryGetTypeInfo, isNotPart, type FieldInfo, type TypeReference } from "../data/reflection";
import { Entity, EmbeddedEntity, ModelEntity, View, RESERVED_FIELDS } from "../data/entity";
import type { BaseEntity, Type, ViewType } from "../data/entity";
import { Localization } from "../data/utils/localization";
import { Enum } from "../data/enum";
import { TelephoneValidator, MultipleTelephoneValidator, EmailValidator } from "../data/validators";

/** PropertyAllowed.None, as the auth filter stamps it on a route (None 0, Read 1, Write 2). */
const PROPERTY_ALLOWED_NONE = 0;

export function buildTypeInfos(blob: MetadataBlobWire): TypeInfosJson {
    const classes = new Map<string, Type<BaseEntity>>();
    for (const ctor of getRegisteredTypes())
        if (!isView(ctor))
            classes.set(ctor.name, ctor);
    const enums = new Map(getRegisteredEnums());

    const types: Record<string, TypeInfoJson> = {};
    for (const [name, tm] of Object.entries(blob.types)) {
        if (tm.kind === "Enum") {
            const enumObject = enums.get(name);
            if (enumObject != null)
                types[name] = enumInfo(name, enumObject);
            continue;
        }
        if (tm.kind === "Container")
            continue;
        const ctor = classes.get(name);
        if (ctor == null)
            continue;
        const info = classInfo(ctor, tm);
        const ops = operationsOf(ctor, blob);
        if (Object.keys(ops).length > 0) info.operations = ops;
        types[cleanTypeName(ctor)] = info;
    }

    return { framework: "altea", apiVersion: ALTEA_API_VERSION, culture: blob.culture, types };
}

function isView(ctor: Type<BaseEntity> | ViewType<View>): ctor is ViewType<View> {
    return ctor === (View as unknown) || ctor.prototype instanceof View;
}

function kindOf(ctor: Type<BaseEntity>): TypeInfoKind {
    if (ctor === (Entity as unknown) || ctor.prototype instanceof Entity) {
        const ti = tryGetTypeInfo(ctor);
        return ti != null && !isNotPart(ti) ? "Part" : "Entity";
    }
    if (ctor.prototype instanceof EmbeddedEntity)
        return "Embedded";
    if (ctor.prototype instanceof ModelEntity && ctor.name.endsWith("RowModel"))
        return "RowModel";
    return "Model";
}

function classInfo(ctor: Type<BaseEntity>, tm: TypeMetadataWire): TypeInfoJson {
    const info: TypeInfoJson = {
        kind: kindOf(ctor),
        niceName: Localization.Internal.typeNiceName(ctor.name),
    };
    if (info.kind === "Entity" || info.kind === "Part")
        info.nicePluralName = Localization.Internal.typeNicePluralName(ctor.name);
    if (tm.hasQuery)
        info.hasQuery = true;

    const routes = tm.routes as Record<string, { propertyAllowed?: number }> | undefined;
    const fields: Record<string, FieldInfoJson> = {};
    const ti = tryGetTypeInfo(ctor);
    for (const [member, fi] of Object.entries(ti?.fields ?? {})) {
        if (RESERVED_FIELDS.has(member) || fi.noSerialize)
            continue;
        // Only a ROOT member's route is keyed by the bare member name. A member reached through an
        // embedded is described under the embedded's own type, which has no owner to be restricted by.
        if (routes?.[member]?.propertyAllowed === PROPERTY_ALLOWED_NONE)
            continue;
        fields[member] = fieldInfo(fi);
    }
    info.fields = fields;
    return info;
}

/**
 * The operations on a type: its own and those of its base classes (the blob ships each under the type
 * that declares it, and the browser walks the prototype chain the same way). The nearest declaration wins.
 */
function operationsOf(ctor: Type<BaseEntity>, blob: MetadataBlobWire): Record<string, OperationInfoJson> {
    const out: Record<string, OperationInfoJson> = {};
    for (let c: Function | null = ctor; c != null && c !== Object && c !== Function.prototype; c = Object.getPrototypeOf(c)) {
        const ops = blob.types[c.name]?.operations;
        if (ops == null) continue;
        for (const [key, om] of Object.entries(ops)) {
            if (key in out) continue;
            const info: OperationInfoJson = { niceName: om.niceName, operationType: om.operationType };
            if (c !== ctor) info.inheritedFrom = cleanTypeName(c as Type<BaseEntity>);
            if (om.canBeNew) info.canBeNew = true;
            if (om.canBeModified) info.canBeModified = true;
            if (om.resultIsSaved) info.resultIsSaved = true;
            if (om.hasCanExecute) info.hasCanExecute = true;
            if (om.hasStates) info.hasStates = true;
            if (om.args != null) info.args = om.args;
            out[key] = info;
        }
    }
    return out;
}

function fieldInfo(fi: FieldInfo): FieldInfoJson {
    const out: FieldInfoJson = { niceName: fi.niceToString(), type: typeReferenceToJson(fi) };
    if (fi.isReadOnly === true) out.isReadOnly = true;
    if (fi.format != null) out.format = fi.format;
    if (fi.unit != null) out.unit = fi.unit;
    if (fi.isMultiline) out.isMultiline = true;
    if (fi.maxLength != null) out.maxLength = fi.maxLength;
    if (fi.validators.some(v => v instanceof TelephoneValidator || v instanceof MultipleTelephoneValidator)) out.isPhone = true;
    if (fi.validators.some(v => v instanceof EmailValidator)) out.isEmail = true;
    return out;
}

export function typeReferenceToJson(tr: TypeReference): TypeReferenceJson {
    let out: TypeReferenceJson;
    const impl = tr.implementations;
    if (tr.isByAll()) {
        out = { name: "Entity", implementations: "[ALL]" };
    } else if (impl != null && impl.kind === "implementedBy") {
        const targets = impl.types();
        out = targets.length === 1
            ? { name: cleanTypeName(targets[0]) }
            : { name: tr.getTypeName() ?? "Entity", implementations: targets.map(t => cleanTypeName(t)) };
    } else {
        const ctor = tr.getFunction();
        const enumObject = tr.getEnum();
        if (ctor != null) {
            out = { name: cleanTypeName(ctor) };
            if (ctor.prototype instanceof EmbeddedEntity) out.isEmbedded = true;
        } else if (enumObject != null) {
            out = { name: enumNameOf(enumObject) ?? tr.typeName, isEnum: true };
        } else {
            out = { name: tr.typeName };
            if (tr.subTypeName != null) out.subType = tr.subTypeName;
        }
    }
    if (tr.lite) out.isLite = true;
    if (tr.array) out.isCollection = true;
    if (tr.isNullable) out.isNullable = true;
    return out;
}

function enumInfo(name: string, enumObject: object): TypeInfoJson {
    const e = enumObject as Record<string, string | number>;
    const enumValues: EnumValueJson[] = Enum.values(e).map(member => {
        const value = e[member];
        return { name: member, value, niceName: Enum.niceName(e, value as never) };
    });
    return {
        kind: "Enum",
        niceName: Enum.niceTypeName(e) ?? Localization.Internal.typeNiceName(name),
        enumValues,
    };
}
