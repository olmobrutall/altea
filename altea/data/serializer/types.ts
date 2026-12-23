// Shared option, context and serializer-contract types for the JSON codec. The
// context/slot/JsonSerializer/FieldPlan shapes are internal (used across the codec's
// modules); only WriteTypes / SerializeOptions / DeserializeOptions are re-exported as
// public API by the barrel.

import type { PrimaryKey, BaseEntity, Entity } from '../entity';
import type { PropertyRoute } from '../propertyRoute';
import type { FieldInfo } from '../reflection';

// ---- Options ---------------------------------------------------------------

export type WriteTypes = 'Always' | 'Auto';

export interface SerializeOptions {
    /** Discriminator verbosity; defaults to "Auto". */
    writeTypes?: WriteTypes;
    /** An immutable snapshot of the role's property-auth rules, resolved async up-front (via
     *  `resolveSerializationAuthContext`) and read SYNCHRONOUSLY by the auth `access` during the walk — so
     *  a concurrent rule invalidation can't null it out mid-serialization. Opaque to the codec. */
    authContext?: unknown;
    /** Pretty-print with this many spaces (JSON.stringify's `space`) — for a dump a person reads or diffs. */
    indent?: number;
    /** An entity reached again while it is still being written (a fat lite back to an owner whose collection holds
     *  the entity again) is written as a REFERENCE — `{ $type, id, $already: true }` — instead of throwing. For a dump
     *  a person reads, as Signum's ObjectDumper prints `[ALREADY]`; the wire keeps the error, where a cycle is a bug. */
    referenceCycles?: boolean;
    /** Leave out the `<field>_translated` values (see setTranslatedFieldProvider), which depend on the
     *  current UI culture — for a dump that must not change with who produced it. */
    avoidTranslations?: boolean;
    /** A `@part` at the ROOT is written as it is inside its owner's collection: without its `@backReference`
     *  and `@rowOrder`. Its back reference is a fat lite to the owner, whose collection holds the part again,
     *  so a part serialized on its own is otherwise always a cycle. The caller restores the two fields. */
    detachedPart?: boolean;
}

export interface DeserializeOptions {
    /** As {@link SerializeOptions.authContext} — the write-gate reads the same captured snapshot. */
    authContext?: unknown;
    /**
     * Supplies the authoritative "original" for an existing entity (id present) so the codec
     * applies onto it — overlaying when `modified`, else keeping it and warning on a baseline
     * mismatch. The returned entity is assumed to carry its clean snapshot. Omit for the
     * client-receive path (build fresh + seed the snapshot from the `modified` flag).
     */
    resolve?: (typeName: string, id: PrimaryKey) => Entity | undefined | null;
    /** Overrides the default console.warn for the not-modified consistency tripwire. */
    onWarn?: (message: string) => void;
    /**
     * Turn the not-modified consistency tripwire into an error (IntegrityCheckException, a 400): an existing
     * entity sent WITHOUT `modified` whose values differ from the stored ones. `?assertModified=true` on a
     * request asks for it (altea-cli always does).
     */
    assertModified?: boolean;
}

// ---- Contexts --------------------------------------------------------------

export interface SerializationContext {
    writeTypes: WriteTypes;
    path: Set<BaseEntity>;   // cycle guard for full-entity references
    referenceCycles?: boolean;   // SerializeOptions.referenceCycles
    // Property-authorization (set only when a SerializationAuth is installed): `route` is the current
    // container's PropertyRoute (managed per-field in serializeFields so an embedded child knows its
    // route); `authMeta` is the current root entity's opaque auth metadata. Undefined = no auth ⇒ the
    // codec behaves exactly as before.
    route?: PropertyRoute;
    authMeta?: unknown;
    authContext?: unknown;   // the captured rule snapshot (SerializeOptions.authContext), read by access
    // The ENTITY whose routes are currently being written — the owner a `<field>_translated` value is
    // looked up against (see setTranslatedFieldProvider). Each entity is its own, a `@part` row included;
    // an embedded keeps its owner's. LEGACY MODE: a part keeps its owner's too and adds its row id below.
    translationOwner?: Entity;
    /** LEGACY MODE: the `@part` row being written under `translationOwner` (Signum's MList RowId). */
    translationRowId?: string;
    avoidTranslations?: boolean;
}

export interface DeserializationContext {
    idMap: Map<string, Entity>;   // intra-payload identity, keyed "TypeName|id"
    resolve?: DeserializeOptions['resolve'];
    onWarn?: DeserializeOptions['onWarn'];
    assertModified?: boolean;
    // Property-authorization write-gate (set only under an installed SerializationAuth, and only on the
    // entity-overlay path): `route` = current container route (per-field, like serialize); `authMeta` =
    // the resolved original's auth metadata. Undefined ⇒ no write gate.
    route?: PropertyRoute;
    authMeta?: unknown;
    authContext?: unknown;   // the captured rule snapshot (DeserializeOptions.authContext), read by access
    // True while reading the children of a NOT-modified original (EntitySerializer's descend): an embedded
    // reached this way is applied only when it is itself marked modified, as in Signum.
    descending?: boolean;
}

// The containing entity for a value being deserialized. `index != null` marks a part-entity
// collection element (so its @backReference/@rowOrder get recovered from the owner + index).
export interface Slot {
    owner?: Entity;
    index?: number;
}

// ---- Serializer contract ---------------------------------------------------

export interface JsonSerializer {
    toJson(value: unknown, sc: SerializationContext, writeType: boolean, parented?: boolean): unknown;
    fromJson(json: unknown, dc: DeserializationContext, existing: unknown, slot?: Slot): unknown;
}

export interface FieldPlan {
    name: string;
    serializer: JsonSerializer;
    isBackReference: boolean;
    isRowOrder: boolean;
    /** The field this entry was built from — the codec's write gate asks it `isReadOnlyFor`. */
    fieldInfo: FieldInfo;
}
