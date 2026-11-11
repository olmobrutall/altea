// JSON (de)serialization for the SERVER-ONLY query sub-tokens (Phase 2 of [[querytoken-to-entities-refactor]]).
//
// The metadata sub-tokens (properties, collection element/count, date parts, …) are generated LOCALLY
// on both sides from the shared token model, so they never cross the wire. Only the tokens the client
// cannot compute — extensions (and later manual / operations) — are produced by the server and shipped
// as JSON, then rebuilt here as real entities token instances hanging off the client's local parent.
//
// This module lives in entities because both sides use it: the server SERIALIZES, the client
// DESERIALIZES. It maps the value objects a token carries — RuntimeType, Implementations, PropertyRoute
// — to/from their name-based wire forms (a ctor can't cross the wire; its clean name can).

import { cleanTypeName, resolveCleanType, resolveEnum, enumNameOf } from "../registration";
import { TypeReference, type TypeName, type SubTypeName } from "../reflection";
import { Implementations } from "../implementations";
import { PropertyRoute } from "../propertyRoute";
import type { QueryToken } from "./tokens/queryToken";
import { ExtensionToken, type ExtensionInfo } from "./tokens/extensionToken";
import { IndexerContainerToken, ExtensionWithParameterToken, type IndexerInfo } from "./tokens/indexerToken";

// ---- TypeReference <-> JSON ------------------------------------------------------------------
// A ctor/enum can't cross the wire — its clean name can; the client rebuilds the `type` thunk via the
// registry (resolveCleanType / resolveEnum). Value types travel as typeName + subTypeName.

export interface TypeReferenceJson {
    typeName?: TypeName;
    subTypeName?: SubTypeName;
    ref?: string;                    // clean name of the referenced entity/embedded ctor or enum
    refKind?: "class" | "enum";
    lite?: boolean;
    array?: boolean;
    isNullable?: boolean;
}

export function serializeTypeReference(tr: TypeReference): TypeReferenceJson {
    const j: TypeReferenceJson = {};
    const ctor = tr.getFunction();
    const en = tr.getEnum();
    if (ctor != undefined) { j.ref = cleanTypeName(ctor); j.refKind = "class"; }
    else if (en != undefined) { j.ref = enumNameOf(en) ?? ""; j.refKind = "enum"; }
    else { j.typeName = tr.typeName; if (tr.subTypeName != undefined) j.subTypeName = tr.subTypeName; }
    if (tr.lite) j.lite = true;
    if (tr.array) j.array = true;
    if (tr.isNullable) j.isNullable = true;
    return j;
}

export function deserializeTypeReference(j: TypeReferenceJson): TypeReference {
    const tr = new TypeReference({ typeName: j.typeName, subTypeName: j.subTypeName, lite: j.lite, array: j.array, isNullable: j.isNullable });
    if (j.ref != undefined) {
        const name = j.ref;
        tr.type = j.refKind === "enum"
            ? () => { const e = resolveEnum(name); if (e == undefined) throw new Error(`deserializeTypeReference: enum '${name}' is not registered`); return e; }
            : () => { const c = resolveCleanType(name); if (c == undefined) throw new Error(`deserializeTypeReference: type '${name}' is not registered`); return c; };
    }
    return tr;
}

// ---- Implementations <-> JSON (the @implementedBy clean-name list, or "[ALL]") ---------------

export function serializeImplementations(i: Implementations | undefined): string | undefined {
    if (i == undefined) return undefined;
    return i.isByAll ? "[ALL]" : i.types.map(cleanTypeName).join(", ");
}

export function deserializeImplementations(s: string | undefined): Implementations | undefined {
    if (s == undefined) return undefined;
    if (s === "[ALL]") return Implementations.byAll;
    const ctors = s.split(", ").map(n => {
        const c = resolveCleanType(n);
        if (c == undefined) throw new Error(`deserializeImplementations: type '${n}' is not registered`);
        return c;
    });
    return Implementations.by(...ctors);
}

// ---- Server-only token <-> JSON --------------------------------------------------------------

// A serialized server-only token. `tokenType` discriminates the concrete class; the remaining fields
// are its serializable metadata.
export type ServerTokenJson = ExtensionTokenJson | IndexerContainerTokenJson | ExtensionWithParameterTokenJson;

export interface ExtensionTokenJson {
    tokenType: "Extension";
    key: string;
    niceName: string;
    resultType: TypeReferenceJson;
    isProjection: boolean;
    forceUnit?: string;
    forceFormat?: string;
    implementations?: string;
    propertyRoute?: string;
    allowedReason?: string | null;
    /** Present only when false (Signum's `Inherit = false`). */
    inherit?: false;
}

/** A registration with a parameter, as the blob ships it: the `[Prefix]` container, without its keys. */
export interface IndexerContainerTokenJson {
    tokenType: "IndexerContainer";
    key: string;
    prefix: string;
    niceName: string;
    resultType: TypeReferenceJson;
    implementations?: string;
    propertyRoute?: string;
    autoExpand: boolean;
    allowedReason?: string | null;
}

/** One child of a container, as the sub-tokens endpoint lists it. */
export interface ExtensionWithParameterTokenJson {
    tokenType: "ExtensionWithParameter";
    key: string;
    parameterKey: string;
    niceName: string;
}

// Whether a token is one the client CANNOT generate from local metadata and must fetch — i.e. one
// `serializeServerToken` knows how to ship. Used to pick the server-only tokens out of a parent's
// full sub-token set.
export function isServerOnlyToken(token: QueryToken): boolean {
    return token instanceof ExtensionToken || token instanceof IndexerContainerToken || token instanceof ExtensionWithParameterToken;
}

// Server side: flatten a generated server-only token to its wire form (resolving the lazy
// niceName / allowedReason thunks in the request's culture + auth context).
export function serializeServerToken(token: QueryToken): ServerTokenJson {
    if (token instanceof ExtensionToken)
        return serializeExtensionInfo(token.info);
    if (token instanceof IndexerContainerToken)
        return serializeIndexerInfo(token.info);
    if (token instanceof ExtensionWithParameterToken)
        return { tokenType: "ExtensionWithParameter", key: token.key, parameterKey: token.parameter.key, niceName: token.parameter.niceName };
    throw new Error(`serializeServerToken: unsupported token ${token.constructor.name} (fullKey '${token.fullKey()}')`);
}

/**
 * The wire form of a registration itself, with no token built around it — what the metadata blob ships
 * per declaring type. Same output as `serializeServerToken` over a token carrying this info, because it
 * is the same information: an ExtensionInfo says nothing about WHICH parent it hangs off, which is
 * exactly why it can be shipped once per type instead of once per token.
 *
 * Resolves the lazy niceName / allowedReason thunks, so it must run inside the request's culture + auth
 * context — as the metadata blob's assembly does.
 */
export function serializeExtensionInfo(i: ExtensionInfo): ExtensionTokenJson {
    return {
        tokenType: "Extension",
        key: i.key,
        niceName: i.niceName(),
        resultType: serializeTypeReference(i.resultType),
        isProjection: i.isProjection,
        forceUnit: i.forceUnit,
        forceFormat: i.forceFormat,
        implementations: serializeImplementations(i.implementations),
        propertyRoute: i.propertyRoute?.toString(),
        allowedReason: i.allowedReason?.() ?? null,
        ...(i.inherit === false ? { inherit: false as const } : {}),
    };
}

// Client side: rebuild the token as a real entities instance hanging off the local `parent`. The
// resolved niceName / allowedReason come back as constant thunks; `serverInfo` stays undefined (a
// client token never builds a SQL expression).
export function deserializeServerToken(json: ServerTokenJson, parent: QueryToken): QueryToken {
    switch (json.tokenType) {
        case "Extension": {
            const info: ExtensionInfo = {
                key: json.key,
                niceName: () => json.niceName,
                resultType: deserializeTypeReference(json.resultType),
                isProjection: json.isProjection,
                forceUnit: json.forceUnit,
                forceFormat: json.forceFormat,
                implementations: deserializeImplementations(json.implementations),
                propertyRoute: json.propertyRoute != undefined ? PropertyRoute.parseFull(json.propertyRoute) : undefined,
                allowedReason: () => json.allowedReason ?? null,
                inherit: json.inherit,
            };
            return new ExtensionToken(parent, info);
        }
        case "IndexerContainer": {
            const info: IndexerInfo = {
                prefix: json.prefix,
                niceName: () => json.niceName,
                resultType: deserializeTypeReference(json.resultType),
                implementations: deserializeImplementations(json.implementations),
                propertyRoute: json.propertyRoute != undefined ? PropertyRoute.parseFull(json.propertyRoute) : undefined,
                autoExpand: json.autoExpand,
                allowedReason: () => json.allowedReason ?? null,
            };
            return new IndexerContainerToken(parent, info);
        }
        case "ExtensionWithParameter": {
            if (!(parent instanceof IndexerContainerToken))
                throw new Error(`A parameter token needs its [container] as parent, not "${parent.fullKey()}"`);
            return new ExtensionWithParameterToken(parent, { key: json.parameterKey, niceName: json.niceName });
        }
    }
}

/** The blob's form of a registration with a parameter — its container, whose keys are listed on demand. */
export function serializeIndexerInfo(i: IndexerInfo): IndexerContainerTokenJson {
    return {
        tokenType: "IndexerContainer",
        key: "[" + i.prefix + "]",
        prefix: i.prefix,
        niceName: i.niceName(),
        resultType: serializeTypeReference(i.resultType),
        implementations: serializeImplementations(i.implementations),
        propertyRoute: i.propertyRoute?.toString(),
        autoExpand: i.autoExpand,
        allowedReason: i.allowedReason?.() ?? null,
    };
}
