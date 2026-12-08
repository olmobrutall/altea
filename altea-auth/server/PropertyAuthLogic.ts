import "@altea/altea/server"; // Entity.save()/delete()
import "@altea/altea/server/dynamicQuery/fluentIncludeQuery"; // withQuery
import { SchemaBuilder } from "@altea/altea/server/schema";
import { ResetLazy } from "@altea/altea/server/resetLazy";
import { table } from "@altea/altea/server/table";
import { Entity, type BaseEntity, type PrimaryKey, type Type } from "@altea/altea/data/entity";
import type { Lite } from "@altea/altea/data/lite";
import { PropertyRoute, isOwnedPart } from "@altea/altea/data/propertyRoute";
import { cleanTypeName } from "@altea/altea/data/registration";
import { PropertyRouteLogic } from "@altea/altea/server/propertyRouteLogic";
import { PropertyRouteEntity } from "@altea/altea/data/propertyRouteEntity";
import { getRegisteredTypes, isEntityType } from "@altea/altea/data/registration";
import { TypeLogic, type TypeCaches } from "@altea/altea/server/typeLogic";
import { SqlPreCommand, SqlPreCommandSimple, Spacing } from "@altea/altea/server/sync/sqlPreCommand";
import { Connector } from "@altea/altea/server/connection/connector";
import { SymbolLogic } from "@altea/altea/server/symbolLogic";
import { TypeEntity } from "@altea/altea/data/typeEntity";
import { AuthLogic, RoleGraph } from "./AuthLogic";
import { TypeAuthLogic } from "./TypeAuthLogic";
import { PermissionAuthLogic } from "./PermissionAuthLogic";
import { TypeConditionLogic } from "./TypeConditionLogic";
import { MergeStrategy, RoleEntity } from "../data/Role";
import {
    RulePropertyEntity, RulePropertyConditionEntity, RulePropertyConditionEntity_Condition,
    RulePermissionEntity, RuleTypeEntity, PropertyRulePack, PropertyAllowedRule, PropertyAllowed, TypeAllowed,
    PropertyWithConditionsModel, PropertyConditionRuleModel, TypeConditionSymbol, TypeConditionSetModel,
    typeAllowedUI, typeBasicToProperty,
} from "../data/Rules";
import { BasicPermission } from "@altea/altea/data/permissionSymbol";
import { WithConditions, ConditionRule, evaluateConditions, sliceValue, adjustShape, assertHasConditions, maxUI } from "./WithConditions";
import { section, groupByRole, attrs, conditionsXml, parseEnum, sectionRows, syncRulesScript, conditionedRules, isLegacyPartRule, conditionSymbols, typeReplacementKey, type AuthImportCtx } from "./AuthRulesXml";
import type { AuthExportCtx } from "./AuthLogic";
import { setSerializationAuth, type PropertyAccess } from "@altea/altea/data/serializer/graphSerializers";
import { Serializer } from "@altea/altea/data/serializer";
import { setRequestDeserializer } from "@altea/altea/server/webApi";
import { ServerReadOnlyLogic } from "@altea/altea/server/serverReadOnlyLogic";
import { exploreModifiables, responseRoots } from "@altea/altea/server/graphExplorer";
import * as Database from "@altea/altea/server/Database";
import { Saver } from "@altea/altea/server/saver";

// Port of Signum.Authorization's Rules/PropertyAuthLogic.cs — see port/Auth.md.
//
// A role's allowance per property route: None → hidden, Read → read-only, Write. A property is CAPPED by
// its type's UI-read allowance — it cannot be more accessible than its type (`typeCeilingWC`) — and with
// no explicit rule takes Signum's automatic upgrade, which is the part worth stating precisely: a role WITHOUT
// `BasicPermission.AutomaticUpgradeOfProperties` defaults to NONE, so properties are HIDDEN unless
// explicitly granted; otherwise it follows its type, up to the route's MaxAutomaticUpgrade.
//
// A rule POINTS at a `PropertyRouteEntity` row, as in Signum, but the runtime CACHES are keyed by
// (rootType id, path) rather than by the row: there is no ambient EntityCache, so two reads of one row
// are different objects.
//
// ENFORCEMENT is the serializer's write gate, installed via `setSerializationAuth`, and it needs a
// per-request SNAPSHOT: the codec is SYNCHRONOUS, so it calls `resolveContext` ONCE — async, before the
// walk — to capture an immutable SerializationAuthContext (the role graph + type rules + property rules,
// each awaited off a ResetLazy), and `access` then folds over THAT synchronously. A snapshot is also
// immune to a concurrent `invalidate()`, which a permanently-warm cache is not. None → the value is
// omitted server→client and its line hidden; Read → read-only, kept on save; Write → normal.
const compositeKey = (typeId: PrimaryKey, path: string): string => `${String(typeId)}|${path}`;

/** Signum's `WithConditions<PropertyAllowed>.Max()`: the most permissive of the fallback and every rule. */
const maxConditioned = (wc: WithConditions<PropertyAllowed>): PropertyAllowed =>
    wc.conditionRules.reduce((max, cr) => cr.allowed > max ? cr.allowed : max, wc.fallback);

// And, since it is fully synchronous once loaded, it IS the serialization
// auth context (Phase 2): the codec's async boundary resolves ONE of these (`resolveContext`) and the sync
// `access` reads it. Holds the property rules + role graph + the captured TYPE-rule cache (a property is
// capped by, and defaults to, its type's UI-read allowance). A concurrent invalidate() can't affect an
// in-flight serialization — the instance the request captured is frozen.
class PropertyRulesCache {
    constructor(
        private readonly propRules: Map<string, Map<PrimaryKey | string, WithConditions<PropertyAllowed>>>,
        private readonly graph: RoleGraph,
        private readonly typeCache: TypeAuthLogic.TypeRulesCache,
        // The AutomaticUpgradeOfProperties gate, resolved SYNCHRONOUSLY per role: a role that lacks it
        // defaults an un-ruled property to None instead of following its type.
        private readonly autoUpgradeAllowed: (roleKey: string) => boolean,
    ) { }

    // Per-instance property access for the current role (serializer path), evaluated against the concrete
    // root ENTITY (so type conditions resolve). No role / auth off / unknown route → Write (fail open). The
    // per-instance value is clamped to the type's per-instance UI-read allowance.
    access(root: Entity, path: string, caches: TypeCaches): PropertyAllowed {
        const roleKey = AuthLogic.currentRoleKey();
        if (roleKey == null || !AuthLogic.isEnabled())
            return PropertyAllowed.Write;
        // Absent for a type with no row in the DB type table — nothing to gate.
        const typeId = caches.tryTypeToId(root.getType());
        if (typeId == null)
            return PropertyAllowed.Write;
        const wc = this.propAllowed(typeId, compositeKey(typeId, path), caches, roleKey);
        const ceilingWC = this.typeCache.getAllowed(typeId, caches, roleKey);
        // Signum's CalculateAuthSerializationMetadata: an entity not saved yet (a case activity being
        // constructed or registered) is not evaluated against the conditions — a DB-only condition has no row
        // to ask about — and takes the most permissive value of its rules (`Max()`), as OperationAuthLogic does.
        if (root.isNew)
            return Math.min(maxConditioned(wc), typeBasicToProperty(maxUI(ceilingWC))) as PropertyAllowed;
        const matches = (tc: TypeConditionSymbol): boolean => TypeConditionLogic.inTypeCondition(root, tc);
        const prop = evaluateConditions(wc, matches);
        const ceil = typeBasicToProperty(typeAllowedUI(evaluateConditions(ceilingWC, matches)));
        return Math.min(prop, ceil) as PropertyAllowed;
    }

    getAllowed(typeId: PrimaryKey, path: string, caches: TypeCaches, roleKey: string): WithConditions<PropertyAllowed> {
        return this.propAllowed(typeId, compositeKey(typeId, path), caches, roleKey);
    }

    // The type's UI-read allowance mapped to a property WithConditions — the per-slice CEILING (a property
    // can't exceed its type, conditions included), and what the automatic upgrade follows.
    typeCeilingWC(typeId: PrimaryKey, caches: TypeCaches, roleKey: string): WithConditions<PropertyAllowed> {
        return this.typeCache.getAllowed(typeId, caches, roleKey).mapWithConditions(t => typeBasicToProperty(typeAllowedUI(t)));
    }

    // Port of Signum's PropertyCache: a role's allowance is its explicit rule, else — with no base role —
    // its DEFAULT, else the MERGE of its base roles, both with the automatic upgrade (see the header).
    private propAllowed(typeId: PrimaryKey, key: string, caches: TypeCaches, roleKey: string): WithConditions<PropertyAllowed> {
        return this.propRules.get(roleKey)?.get(key) ?? this.allowedBase(typeId, key, caches, roleKey);
    }

    private allowedBase(typeId: PrimaryKey, key: string, caches: TypeCaches, roleKey: string): WithConditions<PropertyAllowed> {
        const parents = [...this.graph.relatedTo(roleKey)];
        return parents.length === 0
            ? this.defaultValue(typeId, key, caches, roleKey)
            : this.merge(typeId, key, caches, roleKey, parents);
    }

    // Signum's GetDefaultValue: the type's allowance, as it is for a default-allowed role, None without
    // AutomaticUpgradeOfProperties, else capped by the route's MaxAutomaticUpgrade.
    private defaultValue(typeId: PrimaryKey, key: string, caches: TypeCaches, roleKey: string): WithConditions<PropertyAllowed> {
        const typeAllowed = this.typeCeilingWC(typeId, caches, roleKey);
        if (this.graph.getDefaultAllowed(roleKey))
            return typeAllowed;
        if (!this.autoUpgradeAllowed(roleKey))
            return coerceProp(typeAllowed, PropertyAllowed.None);
        const maxUp = PropertyAuthLogic.maxAutomaticUpgradeOf(key);
        return maxUp == null ? typeAllowed : coerceProp(typeAllowed, maxUp);
    }

    // Signum's Merge: the base roles' values in the type's shape, and — with the permission — a slice
    // upgraded to the type's value where every base role that produced it was itself following its type.
    private merge(typeId: PrimaryKey, key: string, caches: TypeCaches, roleKey: string, parents: string[]): WithConditions<PropertyAllowed> {
        const union = this.graph.getMergeStrategy(roleKey) === MergeStrategy.Union;
        const collapse = (values: PropertyAllowed[]): PropertyAllowed =>
            values.reduce((x, y) => (union ? Math.max(x, y) : Math.min(x, y)) as PropertyAllowed, union ? PropertyAllowed.None : PropertyAllowed.Write);

        const tac = this.typeCeilingWC(typeId, caches, roleKey);
        const bases = parents.map(p => adjustShape(this.propAllowed(typeId, key, caches, p), tac));
        const best = bases.length === 1 ? bases[0]! : new WithConditions<PropertyAllowed>(
            collapse(bases.map(x => x.fallback)),
            tac.conditionRules.map((cr, i) => new ConditionRule<PropertyAllowed>(cr.typeConditions, collapse(bases.map(x => x.conditionRules[i]!.allowed)))));

        if (!this.autoUpgradeAllowed(roleKey))
            return best;

        const maxUp = PropertyAuthLogic.maxAutomaticUpgradeOf(key);
        const upgrade = (merged: PropertyAllowed, pairs: { base: PropertyAllowed; fromType: PropertyAllowed }[], fromType: PropertyAllowed): PropertyAllowed =>
            pairs.filter(x => x.base === merged).every(x => x.fromType === merged)
                ? (maxUp != null && maxUp <= fromType ? maxUp : fromType)
                : merged;

        const basesFromType = parents.map(p => adjustShape(this.typeCeilingWC(typeId, caches, p), tac));
        return new WithConditions<PropertyAllowed>(
            upgrade(best.fallback, bases.map((x, j) => ({ base: x.fallback, fromType: basesFromType[j]!.fallback })), tac.fallback),
            tac.conditionRules.map((cr, i) => new ConditionRule<PropertyAllowed>(cr.typeConditions,
                upgrade(best.conditionRules[i]!.allowed,
                    bases.map((x, j) => ({ base: x.conditionRules[i]!.allowed, fromType: basesFromType[j]!.conditionRules[i]!.allowed })),
                    cr.allowed))));
    }

    getAllowedBase(typeId: PrimaryKey, path: string, caches: TypeCaches, roleKey: string): WithConditions<PropertyAllowed> {
        return this.allowedBase(typeId, compositeKey(typeId, path), caches, roleKey);
    }
}

/** Signum's CoerceSimple: every slice capped at `max`, the shape kept. */
function coerceProp(wc: WithConditions<PropertyAllowed>, max: PropertyAllowed): WithConditions<PropertyAllowed> {
    return wc.mapWithConditions(v => Math.min(v, max) as PropertyAllowed);
}

/** The per-request serialization snapshot: the property rules AND the type↔id caches the synchronous
 *  `access` resolves the root entity's type through. Both are resolved at the codec's async boundary, so one
 *  walk sees one consistent world. */
interface SerializationContext {
    readonly cache: PropertyRulesCache;
    readonly caches: TypeCaches;
}

export namespace PropertyAuthLogic {
    let started = false;
    let rulesLazy: ResetLazy<PropertyRulesCache>;

    export function isStarted(): boolean {
        return started;
    }

    export function start(sb: SchemaBuilder): void {
        if (started)
            return;
        started = true;
        TypeAuthLogic.registerDimensionSummary("properties", sliceSummary); // grid icon colour summary
        // A property rule POINTS at a route row, so this module owns bringing the table along — which is
        // where Signum starts it from too.
        PropertyRouteLogic.start(sb);
        // No `withQuery()` — see TypeAuthLogic.
        sb.include(RulePropertyEntity);

        // A route the sync is REMOVING — one naming a property the type no longer has — takes the rules
        // that point at it with it, or its DELETE fails on `rule_property.resource_id`. Four modules ported
        // this cascade (Dynamic, Help, Tour, Translations) and this one, the module that OWNS the pointing
        // table, did not: a Southwind database with a stale route and a rule on it produced a script that
        // could not run.
        //
        // The sweep is spelled out INNERMOST-FIRST because the rule's condition rows are `@part` rows two
        // levels deep — a condition row, and the TypeConditionSymbols it ANDs.
        sb.schema.entityEvents(PropertyRouteEntity).preDeleteSqlSync.push(property =>
            deleteRulesForRoute(sb, property.id));
        // invalidateWith RuleType too: the no-rule default / coerced ceiling derive from the type's UI-read
        // allowance, so a type-rule change must reset the property cache.
        rulesLazy = sb.globalLazy(async () => new PropertyRulesCache(
            await loadRules(), await AuthLogic.roleGraph(), await TypeAuthLogic.rulesCache(), await autoUpgradePredicate()),
            // Also invalidate on RulePermission: the no-rule default derives from the
            // AutomaticUpgradeOfProperties permission, so a permission-rule change must reset this cache.
            // PropertyRouteEntity too: the cache is keyed by the route's PATH, which the routes table's own
            // synchronization rewrites in place when a member is renamed.
            { invalidateWith: [RulePropertyEntity, RuleTypeEntity, RulePermissionEntity, RoleEntity, PropertyRouteEntity] });
        AuthLogic.invalidateBlobWith(rulesLazy);   // the blob is filtered per role, so a rule change stales it
        // The serializer is SYNCHRONOUS. Per request the codec calls `resolveContext` ONCE (async, before the
        // walk) to capture the loaded PropertyRulesCache — which IS the serialization-auth context — and then
        // reads it synchronously in `access`. A concurrent invalidate() can't affect an in-flight walk: the
        // instance the request captured is FROZEN.
        setSerializationAuth({
            getMetadata: root => root,   // the root ENTITY — access evaluates its type-conditions per instance
            access: (route, meta, context) => {
                const ctx = context as SerializationContext | undefined;
                return ctx == null ? "writable"
                    : toAccess(ctx.cache.access(meta as Entity, route.propertyString(), ctx.caches));
            },
            // BOTH halves of the snapshot: the rules AND the type↔id caches the sync `access` resolves the
            // root's type through. Resolved once per request, so an in-flight walk sees one consistent
            // world even if a rule save or a schema sync lands mid-serialization.
            resolveContext: async (): Promise<SerializationContext> =>
                ({ cache: await rulesLazy.value(), caches: await TypeLogic.caches() }),
            // `access` reads each root's DB-only type conditions synchronously. Signum's InTypeCondition
            // loads a missing value on demand; here it is loaded for the whole response before the walk.
            // The values loaded for this response live only while it is written (see inResponseScope).
            prepare: (value, write) => TypeConditionLogic.inResponseScope(async () => {
                await TypeAuthLogic.fillMissingTypeConditions(exploreModifiables(responseRoots(value)));
                write();
            }),
        });
        // The WRITE gate: make the retrieve implicit in the request deserializer. When the body carries an
        // existing (id) + modified root entity, load its DB original and overlay the incoming changes onto
        // it — so the codec keeps read-only / hidden properties at their stored value. Everything else
        // deserializes exactly as before (new entities, references, non-entity bodies).
        setRequestDeserializer(deserializeRequest);
        AuthLogic.registerXmlExporter(exportXml);
        AuthLogic.registerXmlImporter(importXml);
    }

    // Signum's EntityJsonConverter (WebAPI strategy): every EXISTING entity a request carries is the stored
    // one, never the client's copy. Signum reads the graph top-down, hands each property its current value
    // as `existingValue`, and calls Database.Retrieve only for an entity no loaded graph already holds —
    // usually just the root. The codec here is synchronous, so those retrieves happen BEFORE it, batched:
    //   1. a dry parse lists the existing entities the body names (the codec knows each node's type);
    //   2. the first one — the root — is retrieved, and its graph supplies every sub-entity it holds;
    //   3. the rest are retrieved, one query per type;
    //   4. the real parse overlays modified entities onto them through the write gate and reads past the
    //      unmodified ones (see EntitySerializer).
    // An entity that cannot be retrieved (deleted, not readable) is built from the request, as before.
    export async function deserializeRequest(body: string, authContext?: unknown): Promise<unknown> {
        const named: { typeName: string; id: PrimaryKey }[] = [];
        const seen = new Set<string>();
        try {
            Serializer.parse(body, {
                resolve: (typeName, id) => {
                    const k = originalKey(typeName, id);
                    if (!seen.has(k)) { seen.add(k); named.push({ typeName, id }); }
                    return undefined;
                },
                onWarn: () => { /* a dry run: the real parse below warns */ },
            });
        } catch { /* malformed: the real parse below reports it */ }

        const originals = named.length === 0 ? new Map<string, Entity>() : await retrieveOriginals(named);
        return Serializer.parse(body, {
            authContext,
            resolve: (typeName, id) => originals.get(originalKey(typeName, id)),
        });
    }

    function originalKey(typeName: string, id: PrimaryKey): string {
        return typeName + "|" + String(id);
    }

    async function retrieveOriginals(named: { typeName: string; id: PrimaryKey }[]): Promise<Map<string, Entity>> {
        const originals = new Map<string, Entity>();
        const roots: Entity[] = [];
        const addGraph = (retrieved: Entity[]): void => {
            roots.push(...retrieved);
            for (const m of exploreModifiables(retrieved))
                if (m instanceof Entity && m.id != null) {
                    const k = originalKey(cleanTypeName(m.getType()), m.id);
                    if (!originals.has(k))
                        originals.set(k, m);
                }
        };

        // The root first: what its graph holds needs no query of its own (Signum's existingValue).
        const [first, ...rest] = named;
        addGraph(await retrieveSome(first!.typeName, [first!.id]));

        const missing = new Map<string, PrimaryKey[]>();
        for (const n of rest) {
            if (originals.has(originalKey(n.typeName, n.id)))
                continue;
            const ids = missing.get(n.typeName) ?? [];
            missing.set(n.typeName, ids);
            ids.push(n.id);
        }
        for (const [typeName, ids] of missing)
            addGraph(await retrieveSome(typeName, ids));

        // The write gate also keeps members a server-only read-only rule protects, as for the root before.
        await ServerReadOnlyLogic.evaluate(roots);
        return originals;
    }

    // The stored entities of one type, as the current user may read them. Whatever cannot be retrieved is
    // left out, and the request's copy stands in for it.
    async function retrieveSome(typeName: string, ids: PrimaryKey[]): Promise<Entity[]> {
        let ctor: Type<Entity>;
        try { ctor = Entity.resolveType(typeName); } catch { return []; }
        // A part is not a root: it is read with its owner, and stands in for Signum's MList element.
        if (!(ctor.prototype instanceof Entity) || isOwnedPart(ctor))
            return [];
        try {
            return await Database.retrieveList(ctor, ids);
        } catch {
            const found: Entity[] = [];
            for (const id of ids) {
                try { found.push(await Database.retrieve(ctor, id)); } catch { /* deleted / not readable */ }
            }
            return found;
        }
    }

    // Serializer PropertyAllowed → the codec's access verb.
    function toAccess(pa: PropertyAllowed): PropertyAccess {
        return pa === PropertyAllowed.None ? "hidden" : pa === PropertyAllowed.Read ? "readonly" : "writable";
    }

    /** Explicit reset for setPropertyRulePack (whose deletes don't fire `saved`). Saves auto-invalidate.
     *  The next request's resolveContext re-reads the fresh rules into a new PropertyRulesCache. */
    export function invalidate(): void {
        rulesLazy?.reset();
    }

    async function loadRules(): Promise<Map<string, Map<PrimaryKey | string, WithConditions<PropertyAllowed>>>> {
        const caches = await TypeLogic.caches();
        const rows = (await table(RulePropertyEntity).toArray()).filter(r => !isLegacyPartRule(r.resource.rootType.id, caches));
        const symbolById = new Map((await SymbolLogic.cache(TypeConditionSymbol)).symbols().map(s => [String(s.id), s] as const));
        const map = new Map<string, Map<PrimaryKey | string, WithConditions<PropertyAllowed>>>();
        for (const row of rows) {
            const roleKey = row.role.key();
            let inner = map.get(roleKey);
            if (inner == null) { inner = new Map(); map.set(roleKey, inner); }
            inner.set(compositeKey(row.resource.rootType.id, row.resource.path), toWithConditions(row, symbolById));
        }
        return map;
    }

    function toWithConditions(row: RulePropertyEntity, symbolById: Map<string, TypeConditionSymbol>): WithConditions<PropertyAllowed> {
        const conditionRules = [...row.conditionRules]
            .orderBy(a => a.rowOrder)
            .map(cr => new ConditionRule<PropertyAllowed>(
                assertHasConditions(cr.conditions, `RulePropertyConditionEntity ${String(cr.id)} of '${row.resource.rootType.cleanName}.${row.resource.path} for ${row.role.toString()}'`).map(c => {
                    const s = symbolById.get(String(c.symbol.id));
                    if (s == null) throw new Error(`TypeConditionSymbol id ${String(c.symbol.id)} is not registered`);
                    return s;
                }),
                cr.allowed));
        return new WithConditions<PropertyAllowed>(row.fallback, conditionRules);
    }

    /**
     * Signum's `PropertyAuthLogic.SetMaxAutomaticUpgrade(route, allowed)`: the most the automatic upgrade may
     * give this property — typically `None`, for a field a role must be granted explicitly. Read by the cache
     * key once the type ids are known.
     */
    const maxAutomaticUpgrade: { route: PropertyRoute; allowed: PropertyAllowed }[] = [];
    let maxAutomaticUpgradeByKey = new Map<string, PropertyAllowed>();

    export function setMaxAutomaticUpgrade(route: PropertyRoute, allowed: PropertyAllowed): void {
        if (maxAutomaticUpgrade.some(m => m.route.toString() === route.toString()))
            throw new Error(`MaxAutomaticUpgrade of '${route}' is already set`);
        maxAutomaticUpgrade.push({ route, allowed });
    }

    export function maxAutomaticUpgradeOf(key: string): PropertyAllowed | undefined {
        return maxAutomaticUpgradeByKey.get(key);
    }

    // A synchronous AutomaticUpgradeOfProperties predicate for the cache — the loaded permission cache read
    // for the BasicPermission.AutomaticUpgradeOfProperties symbol per role — and the caps by cache key. When
    // permission auth isn't started (minimal setups), fall back to auto-upgrade ON (the pre-gate behaviour).
    async function autoUpgradePredicate(): Promise<(roleKey: string) => boolean> {
        const caches = await TypeLogic.caches();
        const byKey = new Map<string, PropertyAllowed>();
        for (const { route, allowed } of maxAutomaticUpgrade) {
            const typeId = caches.tryTypeToId(route.rootType);
            if (typeId != null)
                byKey.set(compositeKey(typeId, route.propertyString()), allowed);
        }
        maxAutomaticUpgradeByKey = byKey;

        if (!PermissionAuthLogic.isStarted())
            return () => true;
        const permCache = await PermissionAuthLogic.rulesCache();
        const permId = BasicPermission.AutomaticUpgradeOfProperties.id;
        return roleKey => permCache.getAllowed(permId, roleKey);
    }

    // Clamp each slice of a property's WithConditions to the type's per-slice ceiling (a property can't
    // exceed its type). Applied when BUILDING the admin pack AND before PERSISTING, so a
    // value left stranded above a later-downgraded type never renders an empty radio nor gets stored.
    const condSetKey = (tcs: readonly TypeConditionSymbol[]): string => tcs.map(s => String(s.id)).sort().join("&");
    function coerceToCeiling(wc: WithConditions<PropertyAllowed>, ceiling: WithConditions<PropertyAllowed>): WithConditions<PropertyAllowed> {
        const ceilByKey = new Map(ceiling.conditionRules.map(cr => [condSetKey(cr.typeConditions), cr.allowed] as const));
        const clamp = (v: PropertyAllowed, ceil: PropertyAllowed): PropertyAllowed => Math.min(v, ceil) as PropertyAllowed;
        return new WithConditions<PropertyAllowed>(
            clamp(wc.fallback, ceiling.fallback),
            wc.conditionRules.map(cr => new ConditionRule<PropertyAllowed>([...cr.typeConditions], clamp(cr.allowed, ceilByKey.get(condSetKey(cr.typeConditions)) ?? ceiling.fallback))),
        );
    }

    /**
     * Could the CURRENT role reach `requested` on this
     * route under AT LEAST ONE type-condition slice? null when it could, else the reason.
     *
     * "Could" (the max over slices), not "does": the caller is validating a PLAN — the Excel importer asks
     * this of every column before reading a single row — and the per-instance decision is made later, by the
     * serializer / save gate, once there is a row to evaluate the conditions against.
     */
    export async function canBeAllowedFor(typeName: string, path: string, requested: PropertyAllowed): Promise<string | null> {
        const roleKey = AuthLogic.currentRoleKey();
        if (roleKey == null || !AuthLogic.isEnabled())
            return null;

        const caches = await TypeLogic.caches();
        const typeId = caches.tryTypeToId(Entity.resolveType(typeName));
        if (typeId == null)
            return null;

        const wc = (await rulesLazy.value()).getAllowed(typeId, path, caches, roleKey);
        const max = Math.max(wc.fallback, ...wc.conditionRules.map(cr => cr.allowed)) as PropertyAllowed;
        if (max >= requested)
            return null;

        return `Property ${typeName}.${path} is set to ${PropertyAllowed[max]} for ${roleKey}`;
    }

    /**
     * Every RESTRICTED property route of every type, for one role — the property half of the reflection
     * metadata blob. Keyed by the type's REGISTERED
     * name (matching MetadataBlob.types) → PropertyRoute.propertyString().
     *
     * Three values per route, because altea's allowance is condition-dependent while the client has no row
     * to evaluate conditions against:
     *   fallback — the answer when no type condition matches (what a plain type sees),
     *   min/max  — the range across every condition slice.
     * The UI gates on `max` (see the Lines layer): hiding a property the user MIGHT be allowed to edit for
     * this particular row would be wrong, and the serializer still enforces the exact per-instance answer.
     *
     * Unrestricted routes (max == Write) are omitted — the client defaults to writable, so shipping them
     * would be pure payload on a blob that already carries every type.
     */
    /**
     * The routes a rule may be written for, on a type that may have one.
     *
     * A `@part` has NONE of its own: its members are routes of the entity that owns it
     * (`AdditionalInformation/Key` on Product, which `generateRoutes` descends into from there), so a
     * second set rooted at the part would be a second spelling of the same members — and a rule written
     * under one spelling is invisible to a lookup made through the other. See
     * PropertyRoute.assertNotPartRoot. Parts are already absent from the TYPE grid (PartOwnership), so
     * this is the same rule one dimension down.
     */
    // The `@part` a route's member belongs to — the nearest part-typed step ABOVE it (the reference to a
    // part, `details`, is still the owner's own member; `details/product` is the part's). undefined for a
    // member of the route's root.
    function partOf(route: PropertyRoute): Type<Entity> | undefined {
        for (let r = route.parent; r != undefined; r = r.parent) {
            const tr = r.type;
            const ctor = tr.is(Entity) ? tr.getFunction() : undefined;
            if (isOwnedPart(ctor))
                return ctor;
        }
        return undefined;
    }

    function authRoutes(ctor: Type<Entity>): PropertyRoute[] {
        // `includeCasts` is ON: a `@part` reached through a POLYMORPHIC reference has no route root of
        // its own, so without the cast step its members are the one part of the model no rule can name
        // (a dashboard's `parts/content` stopped dead at the reference). With it they are routes of the
        // OWNER, stored under it like every other part's, so there is still one spelling per member.
        // It costs one row set per part implementation, which is what makes it opt-in rather than the
        // default; no-op in legacy mode, where `generateRoutes` suppresses casts.
        return PropertyRoute.generateRoutes(ctor, false, /* includeCasts */ true);   // a `@part` answers [] — see there
    }

    export async function restrictedRoutesForRole(roleKey: string): Promise<Map<string, Map<string, { fallback: PropertyAllowed; min: PropertyAllowed; max: PropertyAllowed }>>> {
        const result = new Map<string, Map<string, { fallback: PropertyAllowed; min: PropertyAllowed; max: PropertyAllowed }>>();
        if (!started)
            return result;
        // ONE await for the whole sweep: the cache's own getAllowed is synchronous, so awaiting per route
        // would turn a metadata fetch into thousands of microtasks.
        const cache = await rulesLazy.value();
        const caches = await TypeLogic.caches();
        for (const ctor of getRegisteredTypes()) {
            if (!isEntityType(ctor))
                continue; // embedded / model / view — reached as a dotted route under its owner instead
            const typeId = caches.tryTypeToId(ctor);
            if (typeId == null) continue; // not in the DB type table
            let byPath: Map<string, { fallback: PropertyAllowed; min: PropertyAllowed; max: PropertyAllowed }> | undefined;
            for (const route of authRoutes(ctor)) {
                const path = route.propertyString();
                const wc = cache.getAllowed(typeId, path, caches, roleKey);
                const all = [wc.fallback, ...wc.conditionRules.map(cr => cr.allowed)];
                const max = Math.max(...all) as PropertyAllowed;
                const min = Math.min(...all) as PropertyAllowed;
                if (min >= PropertyAllowed.Write)
                    continue;
                if (byPath == null) result.set(ctor.name, byPath = new Map());
                byPath.set(path, { fallback: wc.fallback, min, max });
            }
        }
        return result;
    }

    const symbolLite = (s: TypeConditionSymbol): Lite<TypeConditionSymbol> => TypeConditionSymbol.newLite(s.id, s.key);

    /** Min/max access RANK (0 None, 1 Read, 2 Write) over ALL property routes' allowance in one SLICE (the
     *  fallback, or one condition set) — the grid's colour summary for the Properties drill-in of the type
     *  row / a condition row. undefined when the type has no routes. */
    export async function sliceSummary(typeName: string, roleKey: string, slice?: readonly TypeConditionSymbol[]): Promise<{ min: number; max: number } | undefined> {
        const ctor = Entity.resolveType(typeName);
        const caches = await TypeLogic.caches();
        const rules = await rulesLazy.value();
        const typeId = caches.typeToId(ctor);
        const rank = (v: PropertyAllowed): number => v === PropertyAllowed.None ? 0 : v === PropertyAllowed.Read ? 1 : 2;
        let min = 2, max = 0, any = false;
        for (const route of authRoutes(ctor)) {
            const r = rank(sliceValue(rules.getAllowed(typeId, route.propertyString(), caches, roleKey), slice));
            if (r < min) min = r;
            if (r > max) max = r;
            any = true;
        }
        return any ? { min, max } : undefined;
    }

    function toModel(wc: WithConditions<PropertyAllowed>): PropertyWithConditionsModel {
        return PropertyWithConditionsModel.create({
            fallback: wc.fallback,
            conditionRules: wc.conditionRules.map(cr => PropertyConditionRuleModel.create({
                typeConditions: cr.typeConditions.map(symbolLite),
                allowed: cr.allowed,
            })),
        });
    }

    function fromModel(model: PropertyWithConditionsModel, symbolById: Map<string, TypeConditionSymbol>): WithConditions<PropertyAllowed> {
        return new WithConditions<PropertyAllowed>(model.fallback, model.conditionRules.map(cr =>
            new ConditionRule<PropertyAllowed>(
                cr.typeConditions.map(lite => {
                    const s = symbolById.get(String(lite.id));
                    if (s == null) throw new Error(`TypeConditionSymbol id ${String(lite.id)} is not registered`);
                    return s;
                }),
                cr.allowed)));
    }

    // The admin pack for one (role, type): every property route of the type with the role's allowed/base
    // (each a full WithConditionsModel), the coarse type ceiling (coerced), and the ROOT type's registered
    // availableConditions (offered when adding a condition rule).
    export async function getPropertyRulePack(typeName: string, roleId: PrimaryKey): Promise<PropertyRulePack> {
        const role = await table(RoleEntity).filter(r => r.id == roleId).singleOrNull();
        if (role == null)
            throw new Error(`Role '${roleId}' not found`);
        const roleKey = role.toLite().key();
        const ctor = Entity.resolveType(typeName);
        const caches = await TypeLogic.caches();
        const cache = await rulesLazy.value();
        const typeId = caches.typeToId(ctor);
        // The per-slice ceiling = the type's own allowance mapped to PropertyAllowed (a property can't
        // exceed its type for any condition, so a None slice caps that slice's properties at None). Same
        // shape for every route, but emit a fresh model per row (each is an independent transport instance).
        const ceiling = cache.typeCeilingWC(typeId, caches, roleKey); // the per-slice ceiling (same for every route)
        // Every value in the TYPE's shape (its condition sets, in its order), as Signum keeps them: the
        // editor then always edits an existing slice, and `allowed` vs `allowedBase` compare like for like.
        const inTypeShape = (wc: WithConditions<PropertyAllowed>): WithConditions<PropertyAllowed> => coerceToCeiling(adjustShape(wc, ceiling), ceiling);
        const rules: PropertyAllowedRule[] = [];
        for (const route of authRoutes(ctor)) {
            const path = route.propertyString();
            const part = partOf(route);
            rules.push(PropertyAllowedRule.create({
                path,
                part: part != undefined ? cleanTypeName(part) : null,
                allowed: toModel(inTypeShape(cache.getAllowed(typeId, path, caches, roleKey))),
                allowedBase: toModel(inTypeShape(cache.getAllowedBase(typeId, path, caches, roleKey))),
                coerced: toModel(ceiling),
            }));
        }
        const conditionSets = await TypeAuthLogic.conditionSetsForType(typeId, roleKey);
        return PropertyRulePack.create({
            role: role.toLite(),
            type: TypeEntity.newLite(typeId, typeName),
            strategy: MergeStrategy[role.mergeStrategy],
            availableConditions: TypeConditionLogic.conditionsFor(ctor).map(symbolLite),
            availableTypeConditions: conditionSets.map(set => TypeConditionSetModel.create({ typeConditions: set.map(symbolLite) })),
            // In DECLARATION order — `generateRoutes` walks the members as the classes declare them — but
            // with each part's rows together, since the editor draws one table per part and the walk
            // interleaves them with the members around them. `groupBy` keeps both orders: groups by first
            // appearance (the type's own members first, as its first member is), elements as they came.
            rules: rules.groupBy(r => r.part ?? "").flatMap(g => g.elements),
        });
    }

    // Persist the pack (scoped to this type's routes): redundant (allowed==base) → delete; else upsert the
    // fallback + owned condition rows.
    export async function setPropertyRulePack(pack: PropertyRulePack): Promise<void> {
        const role = await table(RoleEntity).filter(r => r.id == pack.role.id).singleOrNull();
        if (role == null)
            throw new Error(`Role '${pack.role.id}' not found`);
        const roleLite = role.toLite();
        const roleKey = roleLite.key();
        const symbolById = new Map((await SymbolLogic.cache(TypeConditionSymbol)).symbols().map(s => [String(s.id), s] as const));
        const caches = await TypeLogic.caches();
        const ceiling = (await rulesLazy.value()).typeCeilingWC(pack.type.id, caches, roleKey); // the per-slice type ceiling (coerce cap)
        const typeEntity = caches.idToEntity(pack.type.id!)!;
        const current = await table(RulePropertyEntity)
            .filter(rp => rp.role == roleLite && rp.resource.rootType.is(typeEntity)).toArray();
        const currentByPath = new Map(current.map(rp => [rp.resource.path, rp]));

        for (const r of pack.rules) {
            const existing = currentByPath.get(r.path);
            // Coerce to the type ceiling (never store a value above the type), then drop no-op condition
            // rows (a slice whose allowed equals the fallback is a last-match-wins no-op).
            // BOTH sides in the type's shape before comparing (Signum's AdjustShape), and stored that way.
            // They used to be compared as they came: the edited value with its condition rows equal to the
            // fallback PRUNED, the base not — so under a conditioned type (Dashboard's UserEntities) a base
            // of {Read, UserEntities→Read} never equalled an untouched {Read}, and saving one property wrote
            // a rule for EVERY property of the type.
            const coerced = coerceToCeiling(adjustShape(fromModel(r.allowed, symbolById), ceiling), ceiling);
            const base = coerceToCeiling(adjustShape(fromModel(r.allowedBase, symbolById), ceiling), ceiling);
            // A rule equal to what the property would resolve to WITHOUT it (the inherited base, which for a
            // root role IS the no-rule default) is redundant → don't store. NB: equality with the type
            // ceiling is NOT redundant anymore — a role without AutomaticUpgradeOfProperties defaults to None,
            // so an explicit "follow the type" rule is meaningful and must be kept.
            const isRedundant = coerced.equals(base);
            if (isRedundant) {
                if (existing != null)
                    await existing.delete();
                continue;
            }
            // A rule stored for the first time may need its ROUTE ROW created with it — which is what makes
            // basics.property_route demand-populated (see PropertyRouteLogic).
            const rp = existing ?? RulePropertyEntity.create({
                role: roleLite,
                resource: PropertyRouteLogic.propertyRouteEntitySync(typeEntity, r.path),
            });
            rp.fallback = coerced.fallback;
            rp.conditionRules = coerced.conditionRules.map(cr => RulePropertyConditionEntity.create({
                allowed: cr.allowed,
                conditions: cr.typeConditions.map(s => RulePropertyConditionEntity_Condition.create({ symbol: symbolLite(s) })),
            }));
            await rp.save();
        }
        invalidate();
    }

    // ---- AuthRules XML --------------------------------------------------------------------------
    async function exportXml(ctx: AuthExportCtx): Promise<{ name: string; content: unknown }> {
        const typeName = new Map((await table(TypeEntity).toArray()).map(t => [String(t.id), t.cleanName]));
        const condKey = new Map((await SymbolLogic.cache(TypeConditionSymbol)).symbols().map(s => [String(s.id), s.key]));
        // Compared as the editor compares them: both in the type's shape, capped at its ceiling.
        const caches = await TypeLogic.caches();
        const rules = await rulesLazy.value();
        const stored = await table(RulePropertyEntity).toArray();
        const byRole = groupByRole(stored.filter(r => {
            const typeId = r.resource.rootType.id!, rk = r.role.key();
            const ceiling = rules.typeCeilingWC(typeId, caches, rk);
            const shaped = (wc: WithConditions<PropertyAllowed>): WithConditions<PropertyAllowed> => coerceToCeiling(adjustShape(wc, ceiling), ceiling);
            return !shaped(rules.getAllowed(typeId, r.resource.path, caches, rk)).equals(shaped(rules.getAllowedBase(typeId, r.resource.path, caches, rk)));
        }));
        return {
            name: "Properties",
            content: section("Property", ctx.orderedRoleKeys, ctx.roleName, byRole, r => {
                const conds = conditionsXml(r.conditionRules, v => PropertyAllowed[v], id => condKey.get(String(id)) ?? String(id));
                return {
                    // Signum's `Type|path`.
                    ...attrs({ Resource: (typeName.get(String(r.resource.rootType.id)) ?? String(r.resource.rootType.id)) + "|" + r.resource.path, Allowed: PropertyAllowed[r.fallback] }),
                    ...(conds.length ? { Condition: conds } : {}),
                };
            }),
        };
    }

    async function importXml(auth: Record<string, unknown>, ctx: AuthImportCtx): Promise<SqlPreCommand | undefined> {
        // Signum's `Type|path`.
        const split = (s: string): { type: string; property: string } => ({ type: s.slice(0, s.indexOf("|")), property: s.slice(s.indexOf("|") + 1) });
        const propertiesReplacementKey = (ctor: Type<Entity>): string => `AuthRules:${ctor.name} Properties`;

        // A type's paths are rename-resolved against its own routes, asked once per type up front.
        const groups = new Map<string, Set<string>>();
        for (const x of sectionRows(auth, "Properties", "Property")) {
            const pp = split(x.Resource);
            let set = groups.get(pp.type);
            if (set == null) groups.set(pp.type, set = new Set());
            set.add(pp.property);
        }
        const routesByType = new Map<Type<Entity>, Set<string>>();
        for (const [typeName, properties] of groups) {
            const ctor = ctx.nameToType.get(ctx.replacements.apply(typeReplacementKey, typeName));
            if (ctor == null)
                continue;
            // modelPaths, not authRoutes: a legacy database's rules also name the routes the model cannot
            // generate (`@legacyPropertyRoute`), and a Signum application still reads them.
            const paths = PropertyRouteLogic.modelPaths(ctor, false);
            await ctx.replacements.askForReplacements(properties, paths, propertiesReplacementKey(ctor));
            routesByType.set(ctor, paths);
        }

        const caches = await TypeLogic.caches();
        const routes = new Map<string, PropertyRouteEntity>();
        const newRoutes: PropertyRouteEntity[] = [];
        const rules = conditionedRules<RulePropertyEntity>(PropertyAllowed);
        return syncRulesScript(auth, ctx, {
            rootName: "Properties",
            elementName: "Property",
            resourceName: PropertyRouteEntity.niceName(),
            stored: (await table(RulePropertyEntity).toArray()).filter(r => !isLegacyPartRule(r.resource.rootType.id, caches)),
            storedKey: r => (caches.idToEntity(r.resource.rootType.id)?.cleanName ?? String(r.resource.rootType.id)) + "|" + r.resource.path,
            // A PropertyRouteEntity row is demand-populated: one no rule named yet is created here and SAVED,
            // with all the others, in beforeScript — one multi-row INSERT instead of a save per route (Signum's
            // 2fe3a82e4b bulk-creates them too).
            toResource: async s => {
                const pp = split(s);
                const typeName = ctx.replacements.apply(typeReplacementKey, pp.type);
                const ctor = ctx.nameToType.get(typeName);
                if (isOwnedPart(ctor as Function | undefined)) {
                    ctx.noteSkipped("Property", s, "a @part in altea: its owner's rules govern it");
                    return undefined;
                }
                const path = ctor == null ? undefined : ctx.replacements.apply(propertiesReplacementKey(ctor), pp.property);
                if (ctor == null || path == null || !routesByType.get(ctor)!.has(path)) {
                    ctx.noteSkipped("Property", s);
                    return undefined;
                }
                const key = typeName + "|" + path;
                if (!routes.has(key)) {
                    const route = PropertyRouteLogic.propertyRouteEntitySync(ctx.typeToEntity(ctor), path);
                    if (route.isNew)
                        newRoutes.push(route);
                    routes.set(key, route);
                }
                return key;
            },
            beforeScript: async () => {
                if (newRoutes.length > 0)
                    await Saver.save(newRoutes);
            },
            resourceText: key => key.slice(key.indexOf("|") + 1), // PropertyRouteEntity.ToString() is its Path
            create: (role, key, x) => RulePropertyEntity.create({
                role,
                resource: routes.get(key)!,
                fallback: parseEnum(PropertyAllowed, x.Allowed),
                conditionRules: (x.Condition ?? []).map(xc => RulePropertyConditionEntity.create({
                    allowed: parseEnum(PropertyAllowed, xc.Allowed),
                    conditions: conditionSymbols(xc, ctx).map(tc => RulePropertyConditionEntity_Condition.create({ symbol: tc.toLite() })),
                })),
            }),
            allowedComment: rules.allowedComment,
            update: rules.update,
        });
    }
}

/**
 * The rows that hang off a property RULE, innermost first, for a route that is being removed. Written as
 * SQL rather than through the query terminals because a PreDeleteSqlSync contributes to a SCRIPT: nothing
 * has run yet, and the rows must go in one statement each, in an order the foreign keys accept.
 */
function deleteRulesForRoute(sb: SchemaBuilder, routeId: PrimaryKey): SqlPreCommand | undefined {
    const b = Connector.current().sqlBuilder;

    const rule = sb.schema.tryTable(RulePropertyEntity);
    const condition = sb.schema.tryTable(RulePropertyConditionEntity);
    const conditionCondition = sb.schema.tryTable(RulePropertyConditionEntity_Condition);
    const resource = rule?.fields["resource"]?.field.columns()[0];
    const ruleOfCondition = condition?.fields["ruleProperty"]?.field.columns()[0];
    const conditionOfCondition = conditionCondition?.fields["rulePropertyCondition"]?.field.columns()[0];
    if (rule == null || condition == null || conditionCondition == null
        || resource == null || ruleOfCondition == null || conditionOfCondition == null)
        return undefined;

    const rules = `SELECT ${b.sqlEscape("id")} FROM ${b.objectName(rule.name)}`
        + ` WHERE ${b.sqlEscape(resource.name)} = ${routeId}`;
    const conditions = `SELECT ${b.sqlEscape("id")} FROM ${b.objectName(condition.name)}`
        + ` WHERE ${b.sqlEscape(ruleOfCondition.name)} IN (${rules})`;

    return SqlPreCommand.combine(Spacing.Simple,
        new SqlPreCommandSimple(`DELETE FROM ${b.objectName(conditionCondition.name)}`
            + ` WHERE ${b.sqlEscape(conditionOfCondition.name)} IN (${conditions});`),
        new SqlPreCommandSimple(`DELETE FROM ${b.objectName(condition.name)}`
            + ` WHERE ${b.sqlEscape(ruleOfCondition.name)} IN (${rules});`),
        new SqlPreCommandSimple(`DELETE FROM ${b.objectName(rule.name)}`
            + ` WHERE ${b.sqlEscape(resource.name)} = ${routeId};`));
}
