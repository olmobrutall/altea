// The entity-graph–aware serializers and the factory that wires them. These are mutually
// recursive with the shared `factory` singleton (a serializer resolves nested serializers
// through it), so they live in one module; the factory-free leaves are in ./leafSerializers.
//
// A `SerializerFactory` resolves the serializer for each field once and caches a
// per-entity-type `EntitySerializer` whose field plan is PRECOMPUTED from reflection — so
// stringify/parse never re-walk metadata per call.

import { Entity, EmbeddedEntity, ModelEntity } from '../entity';
import { newInstance } from '../entity';
import type { Type, PrimaryKey, BaseEntity } from '../entity';
import { Lite, LiteImp, getCustomLites } from '../lite';
import type { CustomLiteClass } from '../lite';
import { isModifiedSelf, getSnapshot, snapshotEqual } from '../changes';
import { getTypeInfo, eachFieldInfo } from '../reflection';
import { bindParentsOwn } from '../parentEntity';
import { IntegrityCheckException } from '../validation';
import type { FieldInfo } from '../reflection';
import { resolveModifiableType, resolveEnum, cleanTypeName } from '../registration';
import { EnumEntity } from '../enumEntity';
import { toInt, Decimal } from '../basics';
import type {
    JsonSerializer, FieldPlan, Slot,
    SerializationContext, DeserializationContext, SerializeOptions, DeserializeOptions,
} from './types';
import { TEMPORAL_TYPE_NAMES, isTemporal } from './temporalHelpers';
import { PropertyRoute, isOwnedPart, usingLegacyPropertyPaths } from '../propertyRoute';
import { ServerReadOnly } from '../serverReadOnly';

// ---- Property-authorization hook (Signum's AuthServer serialization filters) -------------------
//
// OPEN BY DEFAULT: with no auth installed (`_serAuth == null`) the codec behaves exactly as before — the
// whole property-auth path is skipped. An auth module (altea-auth's AuthServer, when PropertyAuthLogic is
// started) installs a SerializationAuth via setSerializationAuth. `access(route, meta)`:
//   'hidden'   → the property is OMITTED from the wire (server→client) and its line is hidden client-side;
//   'readonly' → the property is written but flagged read-only (propsMeta) so the client greys it, and a
//                changed value is REJECTED on save (onWriteViolation);
//   'writable' → normal.
// `getMetadata(root)` returns opaque per-root metadata (the role's property allowances for that instance),
// threaded to `access` so it is computed once per root entity, not per property.
export type PropertyAccess = 'hidden' | 'readonly' | 'writable';
export interface SerializationAuth {
    getMetadata(root: Entity): unknown;
    // `access` is SYNCHRONOUS. `context` is the IMMUTABLE snapshot resolved up-front by `resolveContext`
    // (SerializeOptions.authContext) — access reads the role's rules from it, never from a live cache, so a
    // concurrent rule invalidation cannot affect an in-flight serialization.
    access(route: PropertyRoute, meta: unknown, context: unknown): PropertyAccess;
    // The role's rules load asynchronously; the (de)serialization boundary (async — the web response
    // wrapper + request deserializer) resolves this ONCE, up-front, into an immutable snapshot that is then
    // passed into the sync `stringify`/`parse`. Absent ⇒ no auth (open).
    resolveContext?(): Promise<unknown>;
    // Run on a response value before it is serialized, at the same async boundary. `access` must answer
    // synchronously, but what it reads may still have to come from the database: Signum's InTypeCondition
    // loads a missing type-condition value on demand (FillTypeConditions), which a synchronous walk in
    // Node cannot. This is where that load happens instead, for the whole response at once.
    prepare?(value: unknown): Promise<void>;
}
let _serAuth: SerializationAuth | undefined;
export function setSerializationAuth(auth: SerializationAuth | undefined): void { _serAuth = auth; }

/**
 * The per-instance TRANSLATION of a `@translatable` field, for the current UI culture — installed by
 * @altea/altea-translations through `PropertyRouteTranslationLogic.installSerializerHook`.
 *
 * When one is installed, every translatable field an entity writes is followed by a `<field>_translated`
 * property carrying that text (undefined ⇒ nothing written). Signum ships the same property through a
 * per-type JSON PropertyConverter; here it is one hook on the field loop, because altea already knows
 * each field's PropertyRoute at that point. Read-only: the reader ignores `_translated` keys, since they
 * are not in any serializer PLAN — the translation is edited on its own pages, never through the entity.
 */
export type TranslatedFieldProvider = (entity: Entity, route: PropertyRoute, rowId?: string) => string | null | undefined;
let _translatedField: TranslatedFieldProvider | undefined;
export function setTranslatedFieldProvider(fn: TranslatedFieldProvider | undefined): void { _translatedField = fn; }

/**
 * Signum's `WebEntityJsonConverterFactory.AfterDeserilization.Register<T>(...)`: a per-type callback run on
 * a NEW (id-less) instance right after its fields are applied, free to mutate it in place.
 *
 * Its reason for existing is the DERIVED table: a type whose rows are identified by their CONTENT rather
 * than by an id — `PropertyRouteEntity` is the case Signum ships — is built fresh by a client editor that
 * cannot know the row's id, so it arrives looking new and would INSERT a duplicate. The handler recognises
 * it and points it at the row that already exists (id + not-new + a clean snapshot).
 *
 * It runs on the NEW branch only, where Signum runs it for every entity: on an id-carrying payload there is
 * nothing to resolve, and the other branches deliberately reuse or overlay an existing instance.
 *
 * The callback is SYNCHRONOUS, because the codec is. A handler needing database state keeps a sync snapshot
 * refreshed from its async lazy — the pattern `GlobalsLogic.warmUp` and `CultureInfoLogic` already use.
 */
export type AfterDeserialization<T extends Entity> = (entity: T) => void;
const _afterDeserialization = new Map<Type<BaseEntity>, AfterDeserialization<never>>();
export function registerAfterDeserialization<T extends Entity>(ctor: Type<T>, fn: AfterDeserialization<T>): void {
    _afterDeserialization.set(ctor, fn as AfterDeserialization<never>);
}
function runAfterDeserialization(entity: Entity): void {
    _afterDeserialization.get(entity.getType())?.(entity as never);
}
/** True once a SerializationAuth is installed — lets the save path decide whether to run the write-gate overlay. */
export function hasSerializationAuth(): boolean { return _serAuth != null; }
/**
 * The installed auth's opaque per-root metadata (undefined when no auth is installed) — for a caller
 * that writes properties OUTSIDE the serializer and so has to open the gate itself. Compute it once per
 * root entity, exactly as the codec does, and thread it to {@link propertyWriteAccess}.
 */
export function serializationAuthMetadata(root: Entity): unknown { return _serAuth?.getMetadata(root); }
/**
 * The role's access to ONE property route — Signum's `WebEntityJsonConverterFactory.AssertCanWrite`,
 * minus the throw (the caller decides). 'writable' when no auth module is installed, so a consumer needs
 * no null checks. `context` is the immutable snapshot from {@link resolveSerializationAuthContext}.
 * Sole consumer: server/multiSetter, whose writes bypass the codec entirely.
 */
export function propertyWriteAccess(route: PropertyRoute, meta: unknown, context: unknown): PropertyAccess {
    return _serAuth == null ? 'writable' : _serAuth.access(route, meta, context);
}
/** Resolve the installed auth's immutable rule snapshot (undefined if none). Called at the async
 *  (de)serialization boundary and then threaded into the sync `stringify`/`parse` as `authContext`, so the
 *  synchronous `access` reads a consistent snapshot immune to concurrent invalidation. */
export function resolveSerializationAuthContext(): Promise<unknown> { return _serAuth?.resolveContext?.() ?? Promise.resolve(undefined); }
/** True when the installed auth wants to see a response value before it is serialized. */
export function hasSerializationAuthPrepare(): boolean { return _serAuth?.prepare != null; }
/** Lets the installed auth load what its synchronous `access` will read for `value` (see SerializationAuth.prepare). */
export function prepareSerializationAuth(value: unknown): Promise<void> { return _serAuth?.prepare?.(value) ?? Promise.resolve(); }

// The field route for `name` off `ownerRoute`, or undefined if it can't be built (never gate then).
function fieldRouteOf(ownerRoute: PropertyRoute | undefined, name: string): PropertyRoute | undefined {
    if (ownerRoute == null) return undefined;
    try { return ownerRoute.add(name); } catch { return undefined; }
}

/**
 * The route a `@part` continues: the field route that reached it, stepped into the collection element
 * when that field is one. A part is never a route ROOT (PropertyRoute.assertNotPartRoot), so this is the
 * only route it has — and it is the one its members' rules are stored under (`details/discount`).
 *
 * `undefined` when there is no route in hand, which means no gate: that happens only for a part reached
 * with no owner at all, and the Navigator does not make one navigable.
 */
function continueRoute(route: PropertyRoute | undefined, ctor: Type<Entity>): PropertyRoute | undefined {
    if (route == null) return undefined;
    try {
        const r = route.type.array ? route.add("Item") : route;
        // A POLYMORPHIC reference must name WHICH part this is. Without the cast every implementation's
        // members share one path — `parts/content.title` for a TextPart and an ImagePart alike — which is
        // ambiguous AND matches none of the routes the model generates, since those now spell the cast
        // (`parts/content.(TextPart).title`). So a property rule written on a part content would gate
        // nothing at all. See PropertyRoute.addCast.
        //
        // Suppressed in LEGACY MODE for the same reason `generateRoutes` suppresses it there: no cast
        // route exists in the model set, so gating against one could only ever find nothing.
        if (!usingLegacyPropertyPaths() && r.type.typeInfos().length > 1)
            return r.addCast(ctor);
        return r;
    } catch { return undefined; }
}

// ---- ctor-kind checks + field iterator (serializer-local; the temporal + enum helpers live in
// ./temporalHelpers and ../enum respectively) ----------------------------------------------------

// True for a persisted Entity ctor (gates the id/ticks/toStr handling in EntitySerializer).
function ctorIsEntity(ctor: Function): ctor is Type<Entity> {
    return ctor === Entity || ctor.prototype instanceof Entity;
}
// True for an id-less modifiable (EmbeddedEntity OR ModelEntity) — both (de)serialize the same way.
function ctorIsEmbedded(ctor: Function): ctor is Type<EmbeddedEntity> {
    return ctor === EmbeddedEntity || ctor.prototype instanceof EmbeddedEntity
        || ctor === ModelEntity || ctor.prototype instanceof ModelEntity;
}

// The two-level field walk (own + inherited + mixin) now lives in data/reflection as `eachFieldInfo`,
// where every reader of a mixin's fields shares it — this file had the only copy.
import {
    ValueSerializer, TemporalSerializer, DecimalSerializer, BigIntSerializer, DateSerializer, BlobSerializer, EnumSerializer, ArraySerializer,
} from './leafSerializers';

// Resolve a wire discriminator (`$lite` / `$type`) back to its constructor. Reverse of `cleanTypeName`,
// which also names a closed EnumEntity<E> after its ENUM ("OrderState"): an enum entity has no entry in the
// type registry (enums live in the enum registry, not registerType), so a clean-name miss falls back to the
// enum registry and re-mints the SAME memoized bound ctor via EnumEntity.typeFor. Without this an enum lite
// in an @implementedByAll field (e.g. ColorPalette.specificColors) deserializes to base Entity and the save
// discriminator write (TypeLogic.typeToId) throws "Type 'Entity' is not registered".
function resolveWireType(name: string): Type<BaseEntity> | undefined {
    const ctor = resolveModifiableType(name);
    if (ctor != null)
        return ctor;
    const enumObj = resolveEnum(name);
    return enumObj != null ? EnumEntity.typeFor(enumObj) : undefined;
}

// ---- Lite ------------------------------------------------------------------

const LITE_RESERVED_KEYS = new Set(['id', 'entityType', 'toStr', '_entity']);

// `expectedCtor` is the declared target entity type (undefined for a polymorphic
// `Lite<Entity>` / `@implementedBy` lite — which then always carries `$lite` on the wire).
// `fieldCustomLite` is the field's @customLite override list (Signum's [LiteModel]): a value whose
// resolved type matches an entry's `forEntityType` rebuilds as that class, taking priority over the
// type's globally-registered custom lites.
class LiteSerializer implements JsonSerializer {
    constructor(
        private readonly expectedCtor: Type<Entity> | undefined,
        private readonly fieldCustomLite?: { liteClass: () => unknown; forEntityType: () => unknown }[],
    ) { }

    toJson(value: unknown, sc: SerializationContext, writeType: boolean): unknown {
        const lite = value as Lite<Entity>;
        const o: Record<string, unknown> = {};
        if (writeType || sc.writeTypes === 'Always' || this.expectedCtor == null)
            o.$lite = cleanTypeName(lite.entityType);
        o.id = lite.id ?? null;
        // The STORED display string, not `toString()`: a lite carries a toStr on the wire if and only if
        // it had one in memory. `toString()` is LiteImp's FALLBACK ("<NiceName> <id>") when it has none,
        // and writing that put a made-up name in the field — so a nameless lite arrived looking named,
        // and no receiver could tell the two apart. Null crosses instead, and the receiving LiteImp falls
        // back on its own, which is the same string wherever it is actually displayed.
        const stored = lite instanceof LiteImp ? lite.toStr : lite.toString();
        o.toStr = stored == null || stored === "" ? null : stored;
        for (const key of Object.keys(lite)) {           // custom-lite display fields, flat
            if (LITE_RESERVED_KEYS.has(key)) continue;
            o[key] = factory.dynamic.toJson((lite as unknown as Record<string, unknown>)[key], sc, false);
        }
        const entity = lite.entityOrNull;
        if (entity != null)   // fat lite — the entity's type is the lite's, so Auto omits $type
            o.entity = factory.forEntity(entity.getType()).toJson(entity, sc, sc.writeTypes === 'Always');
        return o;
    }

    fromJson(json: unknown, dc: DeserializationContext, _existing?: unknown, _slot?: Slot): unknown {
        const j = json as Record<string, unknown>;
        const wire = j.$lite as string | undefined;
        const ctor = wire != null ? resolveWireType(wire) : this.expectedCtor;
        if (ctor == null)
            throw new Error(wire != null
                ? `Cannot deserialize lite: unknown type "${wire}"`
                : 'Cannot deserialize lite: no $lite discriminator and no field context');

        const id = (j.id === undefined ? null : j.id) as PrimaryKey;
        let lite: Lite<Entity> | undefined;
        // The field's @customLite override is authoritative for its declared type: a lite of that
        // type on this field IS that model (Signum's [LiteModel] on the property).
        if (this.fieldCustomLite != null) {
            const match = this.fieldCustomLite.find(c => (c.forEntityType() as Type<Entity>) === ctor);
            if (match != null)
                lite = (match.liteClass() as CustomLiteClass).fromJson(j, v => factory.dynamic.fromJson(v, dc, undefined));
        }
        if (lite == null)
            for (const candidate of getCustomLites(ctor as Type<Entity>))
                if (candidate.isCompatible(j)) { lite = candidate.fromJson(j, v => factory.dynamic.fromJson(v, dc, undefined)); break; }
        lite ??= new LiteImp(id, ctor as Type<Entity>, (j.toStr as string | undefined) ?? '');

        if (j.entity != null)
            lite.setEntity(factory.forEntity(ctor as Type<Entity>).fromJson(j.entity, dc, undefined) as Entity);
        return lite;
    }
}

// ---- Polymorphic full-entity reference (@implementedBy / @implementedByAll, non-lite) ------

class PolyReferenceSerializer implements JsonSerializer {
    toJson(value: unknown, sc: SerializationContext): unknown {
        const entity = value as Entity;
        return factory.forEntity(entity.getType()).toJson(entity, sc, /* writeType */ true);
    }
    fromJson(json: unknown, dc: DeserializationContext, existing: unknown, slot?: Slot): unknown {
        const j = json as Record<string, unknown>;
        const ctor = resolveWireType(j.$type as string);
        if (ctor == null) throw new Error(`Cannot deserialize polymorphic reference: unknown type "${String(j.$type)}"`);
        return factory.forEntity(ctor as Type<Entity>).fromJson(j, dc, existing, slot);
    }
}

// ---- Modifiable base (shared entity/embedded field-plan machinery) ---------

abstract class ModifiableSerializer implements JsonSerializer {
    plan: FieldPlan[] = [];   // precomputed by the factory (see build)
    constructor(readonly ctor: Type<BaseEntity>) { }

    abstract toJson(value: unknown, sc: SerializationContext, writeType: boolean, parented?: boolean): unknown;
    abstract fromJson(json: unknown, dc: DeserializationContext, existing: unknown, slot?: Slot): unknown;

    protected serializeFields(m: BaseEntity, sc: SerializationContext, o: Record<string, unknown>, parented: boolean, ownerRoute?: PropertyRoute): void {
        const fieldWriteType = sc.writeTypes === 'Always';
        const gate = _serAuth != null && ownerRoute != null;
        // The translated-field hook needs each field's route too, even with no auth installed.
        const needRoute = gate || (_translatedField != null && ownerRoute != null);
        const propsMeta: string[] = [];
        const serverReadOnly = ServerReadOnly.evaluated(m);
        for (const entry of this.plan) {
            if (parented && (entry.isBackReference || entry.isRowOrder)) continue;   // recoverable
            let fieldRoute: PropertyRoute | undefined;
            let readOnly = false;
            if (needRoute) {
                fieldRoute = fieldRouteOf(ownerRoute, entry.name);
                if (gate && fieldRoute != null) {
                    const acc = _serAuth!.access(fieldRoute, sc.authMeta, sc.authContext);
                    // Signum's propsMeta: "!name" ⇒ hidden (also omit the value), "name" ⇒ read-only.
                    if (acc === 'hidden') { propsMeta.push("!" + entry.name); continue; }
                    readOnly = acc === 'readonly';
                }
            }
            if (readOnly || serverReadOnly?.has(entry.name))
                propsMeta.push(entry.name);
            const v = (m as unknown as Record<string, unknown>)[entry.name];
            const prevRoute = sc.route;
            sc.route = fieldRoute;   // so an embedded child knows its own route
            o[entry.name] = v == null ? null : entry.serializer.toJson(v, sc, fieldWriteType);
            sc.route = prevRoute;
            // The field's translation for the current UI culture (see setTranslatedFieldProvider). The
            // route is needed, so this can only fire where one was computed — which is the case whenever
            // the field belongs to an entity or one of its embeddeds.
            if (_translatedField != null && !sc.avoidTranslations && sc.translationOwner != null && fieldRoute != null) {
                const translated = _translatedField(sc.translationOwner, fieldRoute, sc.translationRowId);
                if (translated != null)
                    o[entry.name + "_translated"] = translated;
            }
        }
        if (propsMeta.length > 0) o.propsMeta = propsMeta;
    }

    protected applyFields(m: BaseEntity, json: Record<string, unknown>, dc: DeserializationContext, ownerRoute?: PropertyRoute, entityOwner?: Entity): void {
        const target = m as unknown as Record<string, unknown>;
        // The nearest ENTITY ancestor, which is what a collection element's @backReference points at.
        // For an entity that is `m` itself; for an EMBEDDED it is the owner passed down from the entity
        // that holds it (an embedded is flattened onto that entity's row, so a collection declared inside
        // one belongs to the entity, not to the embedded — which has no id and no toLite()).
        const owner = m instanceof Entity ? m : entityOwner;
        // APPLYING this container: what lies below it is read normally again, not as below an unmodified
        // entity (see descend).
        const prevDescending = dc.descending;
        dc.descending = false;
        ServerReadOnly.setReceived(m, json.propsMeta);
        // Write gate active only when auth is installed AND we know this container's route (the entity
        // OVERLAY path onto a resolved original — see EntitySerializer.fromJson). New entities / the
        // client-receive path pass no ownerRoute, so nothing is gated there.
        const gate = _serAuth != null && ownerRoute != null;
        for (const entry of this.plan) {
            if (!Object.prototype.hasOwnProperty.call(json, entry.name)) continue;
            const fieldRoute = gate ? fieldRouteOf(ownerRoute, entry.name) : undefined;
            // Write gate: a property the role can't WRITE keeps the ORIGINAL value — the incoming value is
            // ignored (write-protected). Silent-keep (not throw) is deliberate: a HIDDEN property's value
            // was omitted from the wire, so the client echoes null; silently keeping the original avoids a
            // false rejection of a legitimate save AND needs no client-side omission logic.
            if (fieldRoute != null && _serAuth!.access(fieldRoute, dc.authMeta, dc.authContext) !== 'writable')
                continue;
            // The MODEL's own read-only rule — @isReadOnly on the field, then the entity's
            // `isPropertyReadonly` (FieldInfo.isReadOnlyFor, Signum's `PropertyValidator.IsPropertyReadonly`
            // reached through its `AssertCanWrite`). Same guard as the auth gate above, and for the same
            // reason: `ownerRoute` is set only on the OVERLAY path, i.e. the server applying a POSTed graph
            // onto the retrieved original — so `m` still holds the STORED state the rule is about (a shipped
            // order is read-only because the DATABASE says it shipped), and the client-receive path, where
            // the server is the writer, is untouched. Signum THROWS here; this keeps the codec's existing
            // silent-keep, which cannot falsely reject a save: a line the client rendered read-only echoes
            // the value it was given.
            if (ownerRoute != null && (entry.fieldInfo.isReadOnlyFor(m) || ServerReadOnly.evaluated(m)?.has(entry.name)))
                continue;
            const jv = json[entry.name];
            const prevRoute = dc.route;
            dc.route = fieldRoute;   // so an embedded child gates its own sub-fields
            target[entry.name] = jv == null
                ? null
                : entry.serializer.fromJson(jv, dc, target[entry.name], { owner });
            dc.route = prevRoute;

            // Carry the field's TRANSLATION through (see setTranslatedFieldProvider): it is not a
            // reflected field, so the plan loop above would drop it and the write side would be pointless
            // — the whole reason it rides along is that a Line can then show it with no extra call.
            // Assigning it here cannot make the entity dirty: change tracking diffs REFLECTED fields
            // against the snapshot, and this is not one.
            const translated = json[entry.name + "_translated"];
            if (translated != null)
                target[entry.name + "_translated"] = translated;
        }

        // Signum's `AfterDeserialization` → `BindParent()`: this container's @bindParent children now
        // exist, so give them their back-pointer. ONE level is enough here and the recursion would be
        // wasted: a nested modifiable is deserialized before its container, so every level binds its own
        // as the graph is built bottom-up.
        dc.descending = prevDescending;
        bindParentsOwn(m);
    }

    /**
     * Read a NOT-modified container's properties without assigning any of them (Signum: an unmodified
     * entity's changed values are ignored). Each stored value is still handed to its serializer as the
     * existing one, so a modified entity or embedded found below is overlaid in place, through the gate;
     * whatever the serializer returns for this container itself is dropped.
     */
    protected descend(m: BaseEntity, json: Record<string, unknown>, dc: DeserializationContext, ownerRoute?: PropertyRoute, entityOwner?: Entity): void {
        const target = m as unknown as Record<string, unknown>;
        const owner = m instanceof Entity ? m : entityOwner;
        for (const entry of this.plan) {
            if (!Object.prototype.hasOwnProperty.call(json, entry.name)) continue;
            const jv = json[entry.name];
            if (jv == null || typeof jv !== "object") continue;   // a scalar holds no modifiable
            const prevRoute = dc.route;
            const prevDescending = dc.descending;
            dc.route = ownerRoute != null ? fieldRouteOf(ownerRoute, entry.name) : undefined;
            dc.descending = true;
            try {
                entry.serializer.fromJson(jv, dc, target[entry.name], { owner });
            } finally {
                dc.route = prevRoute;
                dc.descending = prevDescending;
            }
        }
    }
}

// ---- Embedded --------------------------------------------------------------

class EmbeddedSerializer extends ModifiableSerializer {
    toJson(value: unknown, sc: SerializationContext, writeType: boolean): unknown {
        const em = value as EmbeddedEntity;
        const o: Record<string, unknown> = {};
        if (writeType) o.$type = cleanTypeName(em.getType());
        if (isModifiedSelf(em)) o.modified = true;
        // An embedded continues the owner's route (set by the parent's serializeFields in sc.route); the
        // root entity's authMeta stays in effect (routes are keyed from the root).
        this.serializeFields(em, sc, o, false, sc.route);
        return o;
    }
    fromJson(json: unknown, dc: DeserializationContext, existing: unknown, slot?: Slot): unknown {
        const j = json as Record<string, unknown>;
        const reused = existing instanceof EmbeddedEntity && existing.constructor === this.ctor;
        // Below a NOT-modified entity (see ModifiableSerializer.descend), an embedded follows its own flag
        // as in Signum: modified → applied; not modified → its values are ignored and only its children read.
        if (dc.descending === true && reused && j.modified !== true) {
            this.descend(existing as EmbeddedEntity, j, dc, dc.route, slot?.owner);
            return existing;
        }
        return this.applyEmbedded(reused ? existing as EmbeddedEntity : newInstance(this.ctor as Type<EmbeddedEntity>), j, dc, slot);
    }

    private applyEmbedded(inst: EmbeddedEntity, j: Record<string, unknown>, dc: DeserializationContext, slot?: Slot): EmbeddedEntity {
        // Continue the owner's route (set by the parent applyFields in dc.route) so the write gate applies
        // to embedded sub-properties too — but only when overlaying an existing embedded (dc.route set).
        // slot.owner is the entity holding this embedded — passed on so a collection declared INSIDE
        // the embedded still recovers a back reference to that entity (see applyFields).
        this.applyFields(inst, j, dc, dc.route, slot?.owner);
        inst._snapshot = j.modified === true ? true : undefined;
        return inst;
    }
}

// ---- Entity ----------------------------------------------------------------

class EntitySerializer extends ModifiableSerializer {
    constructor(override readonly ctor: Type<Entity>) { super(ctor); }

    toJson(value: unknown, sc: SerializationContext, writeType: boolean, parented = false): unknown {
        const entity = value as Entity;
        if (sc.path.has(entity) && sc.referenceCycles)
            return { $type: cleanTypeName(entity.getType()), id: entity.id ?? null, $already: true };
        if (sc.path.has(entity))
            throw new Error(`Cycle detected serializing ${entity.constructor.name} (id=${String(entity.id)}); break entity reference cycles with a Lite<T>.`);
        sc.path.add(entity);
        try {
            const o: Record<string, unknown> = {};
            if (writeType) o.$type = cleanTypeName(entity.getType());
            o.id = entity.id ?? null;
            // A string: JSON has no bigint, and a JSON number would round it (see Entity.rowVersion).
            if (entity.rowVersion != null) o.rowVersion = entity.rowVersion.toString();
            o.toStr = entity.toString();
            if (isModifiedSelf(entity)) o.modified = true;
            // A (re-rooted) entity computes its OWN property-auth metadata (per Signum's IRootEntity step).
            // A `@part` is NOT re-rooted — it stands in for Signum's embedded / MList element, which is not
            // an IRootEntity there either — so it continues the owner's route AND keeps the owner's
            // metadata (its type conditions are the owner's). See PropertyRoute.isOwnedPart.
            const prevMeta = sc.authMeta;
            const isPart = isOwnedPart(entity.constructor);
            // The route is needed by the property-auth gate AND by the translated-field hook, so compute
            // it whenever either is installed.
            const ownerRoute = _serAuth == null && _translatedField == null ? undefined
                : isPart ? continueRoute(sc.route, entity.getType())
                    : PropertyRoute.root(entity.getType());
            if (_serAuth != null && !isPart) sc.authMeta = _serAuth.getMetadata(entity);
            // A part's translations are stored on the part itself — except in LEGACY MODE, where they belong
            // to its OWNER, keyed by the part's row (Signum's TranslatedMList: `Parts/Title` of the dashboard,
            // RowId = the part's id). The same rule as PropertyRoute's translationInstance.
            const prevOwner = sc.translationOwner;
            const prevRowId = sc.translationRowId;
            if (isPart && prevOwner != null && usingLegacyPropertyPaths())
                sc.translationRowId = entity.id == null ? undefined : String(entity.id);
            else {
                sc.translationOwner = entity;
                sc.translationRowId = undefined;
            }
            this.serializeFields(entity, sc, o, parented, ownerRoute);
            sc.translationOwner = prevOwner;
            sc.translationRowId = prevRowId;
            sc.authMeta = prevMeta;
            return o;
        } finally {
            sc.path.delete(entity);
        }
    }

    fromJson(json: unknown, dc: DeserializationContext, existing: unknown, slot?: Slot): unknown {
        const j = json as Record<string, unknown>;
        // Concrete-type delegation: an Always-mode or subtype `$type` routes to that serializer.
        const wire = j.$type as string | undefined;
        if (wire != null) {
            const concrete = resolveWireType(wire);
            if (concrete != null && concrete !== this.ctor)
                return factory.forEntity(concrete as Type<Entity>).fromJson(j, dc, existing, slot);
        }

        const id = (j.id === undefined ? null : j.id) as PrimaryKey | null;
        const modified = j.modified === true;

        // New entity: build; _snapshot stays `true` (modified), like create()/new.
        if (id == null) {
            const inst = newInstance(this.ctor);
            this.applyFields(inst, j, dc);
            this.recover(inst, slot);
            runAfterDeserialization(inst);
            return inst;
        }

        const key = this.ctor.name + '|' + String(id);
        const cached = dc.idMap.get(key);
        if (cached != null) return cached;   // intra-payload identity

        // Reuse an original: an existing-graph instance with the same Type+id, else resolve().
        let original: Entity | undefined | null;
        if (existing instanceof Entity && existing.constructor === this.ctor && existing.id === id)
            original = existing;
        else if (dc.resolve != null)
            original = dc.resolve(cleanTypeName(this.ctor), id);

        if (original != null) {
            dc.idMap.set(key, original);
            // Signum's `retrievedEntity.Ticks = identityInfo.Ticks`: the stored entity takes the version the
            // CLIENT loaded, so a save over a stale copy still fails the concurrency check. Signum does it for a
            // reused `existingValue` too: that one came out of a stored graph as well.
            if (j.rowVersion != null)
                original.rowVersion = BigInt(j.rowVersion as string | number);
            if (modified) {
                // Overlay onto the DB original → the write gate applies (a changed non-writable property is
                // rejected). Metadata is the ORIGINAL's (its type conditions), computed once per root.
                // As on the write side: a `@part` continues the owner's route and keeps the owner's
                // metadata, because it is not a route root and not an IRootEntity.
                const prevMeta = dc.authMeta;
                const isPart = isOwnedPart(this.ctor);
                const ownerRoute = _serAuth == null ? undefined
                    : isPart ? continueRoute(dc.route, this.ctor) : PropertyRoute.root(this.ctor);
                if (_serAuth != null && !isPart) dc.authMeta = _serAuth.getMetadata(original);
                this.applyFields(original, j, dc, ownerRoute);   // overlay; snapshot untouched ⇒ isModifiedSelf reflects it
                dc.authMeta = prevMeta;
                this.recover(original, slot);
            } else {
                this.checkClean(j, original, dc);    // don't apply; trip the wire on mismatch
                // Signum's EntityJsonConverter still reads every property of a NOT-modified entity: its
                // own changes are ignored, but a modified entity or embedded below it is applied (through
                // the write gate). Server overlay path only — the client-receive path has no `resolve`.
                if (dc.resolve != null) {
                    const prevMeta = dc.authMeta;
                    const isPart = isOwnedPart(this.ctor);
                    const ownerRoute = _serAuth == null ? undefined
                        : isPart ? continueRoute(dc.route, this.ctor) : PropertyRoute.root(this.ctor);
                    if (_serAuth != null && !isPart) dc.authMeta = _serAuth.getMetadata(original);
                    this.descend(original, j, dc, ownerRoute);
                    dc.authMeta = prevMeta;
                }
            }
            return original;
        }

        // No baseline (client-receive path): build fresh with the id, then seed the snapshot.
        const inst = newInstance(this.ctor as Type<Entity>);
        inst.id = id;
        inst.isNew = false;
        if (j.rowVersion != null) inst.rowVersion = BigInt(j.rowVersion as string | number);
        dc.idMap.set(key, inst);
        this.applyFields(inst, j, dc);
        this.recover(inst, slot);
        // `modified: true` → the `true` sentinel (unconditionally dirty). Otherwise seed a REAL clean
        // baseline (getSnapshot), NOT the `undefined` "unconditionally clean" sentinel: the client has
        // no change-tracking setters (unlike Signum), so a loaded entity is only diff-trackable if it
        // carries a projection to compare later edits against. With `undefined` an edited field never
        // flips isModifiedSelf, so the client would send no `modified` flag and the save would persist
        // nothing. Equivalent to the server's cleanModified() after a DB retrieve.
        inst._snapshot = modified ? true : getSnapshot(inst);
        return inst;
    }

    // Recover a part-entity element's @backReference (← owner fat lite) and @rowOrder
    // (← array index). Only for collection elements — `slot.index != null` marks them; a
    // plain reference field carries an owner but no index, so nothing is recovered.
    private recover(inst: Entity, slot?: Slot): void {
        if (slot?.owner == null || slot.index == null) return;
        const target = inst as unknown as Record<string, unknown>;
        for (const entry of this.plan) {
            if (entry.isBackReference) target[entry.name] = slot.owner.toLite(true);
            else if (entry.isRowOrder) target[entry.name] = toInt(slot.index);
        }
    }

    // Not-modified consistency tripwire: build the incoming payload in isolation and diff its
    // projection against the resolved original's clean baseline. Never changes data.
    private checkClean(json: Record<string, unknown>, original: Entity, dc: DeserializationContext): void {
        const snap = original._snapshot;
        if (snap == null || snap === true) return;   // no real baseline to compare against
        const pure = this.fromJson(json, { idMap: new Map() }, undefined) as Entity;
        // A collection row's @backReference and @rowOrder are never serialized (they are recovered from the
        // collection that holds the row), and the isolated parse above has no collection: compare without them.
        const recoverable = new Set(this.plan.filter(e => e.isBackReference || e.isRowOrder).map(e => e.name));
        const strip = (s: Record<string, unknown>) => Object.fromEntries(Object.entries(s).filter(([k]) => !recoverable.has(k)));
        const sent = strip(getSnapshot(pure) as Record<string, unknown>);
        const stored = strip(snap as Record<string, unknown>);
        if (!snapshotEqual(sent, stored)) {
            const fields = Object.keys({ ...sent, ...stored })
                .filter(k => !snapshotEqual(sent[k], stored[k]));
            // `?assertModified=true` (altea-cli): an unflagged entity that differs is an error, not a dropped
            // edit. A client that diffs before sending flags what it changed, so a mismatch here means the
            // record changed on the server after it was fetched — or a client bug.
            if (dc.assertModified)
                throw new IntegrityCheckException([{
                    entity: original,
                    errors: Object.fromEntries(fields.map(f => [f, `${cleanTypeName(this.ctor)} ${String(json.id)} was sent without "modified", but '${f}' differs from the stored value. Fetch it again: it may have changed since.`])),
                }]);
            const msg = `deserialize: ${cleanTypeName(this.ctor)} (id=${String(json.id)}) arrived without "modified" but its values differ from the resolved entity (${fields.join(", ")}); changes were NOT applied.`;
            (dc.onWarn ?? ((m: string) => console.warn(m)))(msg);
            // A debugger stops here, at the mismatch, with `json` and `original` in scope; without one this does nothing.
            debugger; // eslint-disable-line no-debugger
        }
    }
}

// ---- Owned part-entity collection (Altea's MList: `Child[]`) ----------------

class PartCollectionSerializer implements JsonSerializer {
    constructor(private readonly element: EntitySerializer) { }

    toJson(value: unknown, sc: SerializationContext, writeType: boolean): unknown {
        return (value as unknown[]).map(el => el == null ? null : this.element.toJson(el, sc, writeType, /* parented */ true));
    }

    fromJson(json: unknown, dc: DeserializationContext, existing: unknown, slot?: Slot): unknown {
        const owner = slot?.owner;
        // Index existing elements by Type+id so a moved element is reused (not rebuilt),
        // preserving its identity and clean snapshot.
        const byId = new Map<string, Entity>();
        if (Array.isArray(existing))
            for (const el of existing)
                if (el instanceof Entity && el.id != null)
                    byId.set(el.constructor.name + '|' + String(el.id), el);

        return (json as unknown[]).map((elJson, i) => {
            const ej = elJson as Record<string, unknown>;
            const elCtor = ej.$type != null ? resolveWireType(ej.$type as string) : this.element.ctor;
            const elId = ej.id;
            const existingEl = (elId != null && elCtor != null) ? byId.get(elCtor.name + '|' + String(elId)) : undefined;
            return this.element.fromJson(ej, dc, existingEl, { owner, index: i });
        });
    }
}

// ---- Dynamic (runtime-dispatched) — top level, dict values, untyped @column(false) fields ---------

class DynamicSerializer implements JsonSerializer {
    toJson(value: unknown, sc: SerializationContext, _writeType?: boolean, _parented?: boolean): unknown {
        if (value == null) return null;
        if (value instanceof Lite) return LITE_DYNAMIC.toJson(value, sc, true);
        if (value instanceof Entity) return factory.forEntity(value.getType()).toJson(value, sc, true);
        // EmbeddedEntity and ModelEntity are both id-less modifiables — serialize both via forEmbedded.
        if (value instanceof EmbeddedEntity || value instanceof ModelEntity) return factory.forEmbedded(value.getType()).toJson(value, sc, true);
        if (isTemporal(value)) return (value as { toString(): string }).toString();
        if (value instanceof Decimal) return value.toString();
        if (typeof value === 'bigint') return value.toString();
        if (value instanceof Date) return value.toISOString();
        if (Array.isArray(value)) return value.map(v => this.toJson(v, sc));
        if (typeof value === 'object') {
            const o: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(value)) o[k] = this.toJson(v, sc);
            return o;
        }
        return value;
    }

    fromJson(json: unknown, dc: DeserializationContext, existing: unknown): unknown {
        if (json == null) return null;
        if (Array.isArray(json)) return json.map(v => this.fromJson(v, dc, undefined));
        if (typeof json === 'object') {
            const j = json as Record<string, unknown>;
            if ('$lite' in j) return LITE_DYNAMIC.fromJson(j, dc, existing);
            if ('$type' in j) {
                const ctor = resolveWireType(j.$type as string);
                if (ctor == null) throw new Error(`Cannot deserialize: unknown type "${String(j.$type)}"`);
                return factory.forCtor(ctor).fromJson(j, dc, existing);
            }
            const o: Record<string, unknown> = {};   // plain dictionary of roots
            for (const [k, v] of Object.entries(j)) o[k] = this.fromJson(v, dc, undefined);
            return o;
        }
        return json;
    }
}

// ---- Factory ---------------------------------------------------------------

const EXCLUDED_FIELD_NAMES = new Set(['id', 'rowVersion']);   // serialized specially by EntitySerializer

class SerializerFactory {
    private readonly entityCache = new Map<Type<Entity>, EntitySerializer>();
    private readonly embeddedCache = new Map<Type<BaseEntity>, EmbeddedSerializer>();
    readonly dynamic = new DynamicSerializer();

    forEntity(ctor: Type<Entity>): EntitySerializer {
        let s = this.entityCache.get(ctor);
        if (s != null) return s;
        s = new EntitySerializer(ctor);
        this.entityCache.set(ctor, s);   // cache BEFORE building the plan (recursive/cyclic types)
        s.plan = this.buildPlan(ctor);
        return s;
    }

    forEmbedded(ctor: Type<BaseEntity>): EmbeddedSerializer {
        let s = this.embeddedCache.get(ctor);
        if (s != null) return s;
        s = new EmbeddedSerializer(ctor);
        this.embeddedCache.set(ctor, s);
        s.plan = this.buildPlan(ctor);
        return s;
    }

    forCtor(ctor: Type<BaseEntity>): ModifiableSerializer {
        return ctorIsEmbedded(ctor) ? this.forEmbedded(ctor) : this.forEntity(ctor as Type<Entity>);
    }

    // Precompute a modifiable's field plan: every reflected field (own + mixin, including
    // @column(false) ones) except @serialize(false) and the specially-handled id/ticks.
    private buildPlan(ctor: Type<BaseEntity>): FieldPlan[] {
        const plan: FieldPlan[] = [];
        eachFieldInfo(ctor, fi => {
            if (fi.noSerialize || EXCLUDED_FIELD_NAMES.has(fi.name)) return;
            plan.push({
                name: fi.name,
                serializer: this.serializerFor(fi),
                isBackReference: fi.isBackReference === true,
                isRowOrder: fi.isRowOrder === true,
                fieldInfo: fi,
            });
        });
        return plan;
    }

    // The serializer for a field's value, including the array wrapper.
    private serializerFor(fi: FieldInfo): JsonSerializer {
        if (!fi.array) return this.elementSerializer(fi);
        const element = this.elementSerializer(fi);
        // A `Child[]` of owned part entities gets identity reconciliation + back-ref/order
        // recovery; `Lite<T>[]` / value arrays are plain element-wise maps.
        return element instanceof EntitySerializer ? new PartCollectionSerializer(element) : new ArraySerializer(element);
    }

    // The serializer for a single (non-array) value.
    private elementSerializer(fi: FieldInfo): JsonSerializer {
        if (fi.isEnum) {
            const e = fi.getEnum() as Record<string, string | number> | undefined;
            if (e == null) throw new Error(`Cannot build serializer: enum field '${fi.name}' is not registered`);
            return new EnumSerializer(e);
        }
        if (fi.lite) {
            // A polymorphic lite (@implementedByAll / @implementedBy) has no single concrete type, so its
            // serializer must be polymorphic (expectedCtor undefined) — otherwise it takes the DECLARED base
            // (`Lite<Entity>` ⇒ Entity) as the expected type and never emits the `$lite` discriminator, so the
            // reader can't recover the target type (Entity isn't a persistable type: TypeLogic.typeToId throws).
            const ctor = fi.implementations != null ? undefined : fi.getFunction() as Type<Entity> | undefined;
            return new LiteSerializer(ctor, fi.customLite);   // undefined ctor ⇒ polymorphic lite
        }
        if (fi.implementations != null) return new PolyReferenceSerializer();

        const ctor = fi.getFunction();
        if (ctor != null && ctorIsEntity(ctor)) return this.forEntity(ctor);
        // A POLYMORPHIC id-less modifiable — a field declared as the abstract `ModelEntity` /
        // `EmbeddedEntity` itself (Signum writes `[ImplementedBy()]`, an empty list, on exactly these).
        // The declared ctor carries no fields, so a fixed EmbeddedSerializer would write an empty object;
        // the dynamic one dispatches on the value's own type and on the `$type` discriminator, which is what
        // makes @altea/altea-workflow's `BpmnEntityPairEmbedded.model` round-trip as the concrete model.
        if (ctor === ModelEntity || ctor === EmbeddedEntity) return this.dynamic;
        if (ctor != null && ctorIsEmbedded(ctor)) return this.forEmbedded(ctor as Type<BaseEntity>);

        if (fi.typeName != null && TEMPORAL_TYPE_NAMES.has(fi.typeName)) return new TemporalSerializer(fi.typeName);
        if (fi.typeName === 'Decimal') return DecimalSerializer;
        if (fi.typeName === 'BigInt') return BigIntSerializer;
        if (fi.typeName === 'Date') return DateSerializer;
        if (fi.typeName === 'Blob') return BlobSerializer;   // Uint8Array ⇄ base64
        if (fi.typeName != null) return ValueSerializer;   // Number / String / Boolean
        return this.dynamic;                               // untyped @column(false) field
    }
}

const factory = new SerializerFactory();
const LITE_DYNAMIC = new LiteSerializer(undefined);

// ---- Public API ------------------------------------------------------------

// The entity-graph JSON codec. Named to mirror the built-in `JSON` object — `stringify` / `parse`
// — and kept distinct from the `@serialize(false)` field decorator (which only toggles whether a
// field is included here).
export const Serializer = {
    /**
     * Serialize an entity graph, a `Lite<T>`, an array, or a plain object of such values to a
     * JSON string. Discriminators follow `options.writeTypes` (default "Auto").
     */
    stringify(obj: unknown, options?: SerializeOptions): string {
        const sc: SerializationContext = {
            writeTypes: options?.writeTypes ?? 'Auto', path: new Set(), authContext: options?.authContext,
            avoidTranslations: options?.avoidTranslations, referenceCycles: options?.referenceCycles,
        };
        const json = options?.detachedPart && obj instanceof Entity && isOwnedPart(obj.constructor)
            ? factory.forEntity(obj.getType()).toJson(obj, sc, true, /* parented */ true)
            : factory.dynamic.toJson(obj, sc, true);
        return JSON.stringify(json, null, options?.indent);
    },

    /**
     * The entity as a person reads or diffs it — what the diff log stores and the time machine compares
     * (Signum's ObjectDumper). Indented, so a line diff shows the change; free of the current culture's
     * translations and of property auth (no `authContext`), so it depends only on the entity.
     */
    dump(obj: unknown): string {
        return Serializer.stringify(obj, { indent: 2, avoidTranslations: true, referenceCycles: true });
    },

    /**
     * Parse a JSON string produced by {@link stringify} back into real entity / lite / value
     * instances. Pass `options.resolve` for the retrieve-and-apply (server) path.
     */
    parse(json: string, options?: DeserializeOptions): unknown {
        const dc: DeserializationContext = { idMap: new Map(), resolve: options?.resolve, onWarn: options?.onWarn, authContext: options?.authContext, assertModified: options?.assertModified };
        return factory.dynamic.fromJson(JSON.parse(json), dc, undefined);
    },
};
