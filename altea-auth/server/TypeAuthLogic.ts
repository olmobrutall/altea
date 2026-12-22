import "@altea/altea/server"; // Entity.save()/delete()
import "@altea/altea/server/dynamicQuery/fluentIncludeQuery"; // withQuery
import { AsyncLocalStorage } from "node:async_hooks";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { isOwnedPart } from "@altea/altea/data/propertyRoute";
import { ResetLazy } from "@altea/altea/server/resetLazy";
import { table } from "@altea/altea/server/table";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import { CallExpression, type Expression, LambdaExpression, PropertyExpression, UnaryExpression } from "@altea/altea/server/linq/expressions";
import { ClassType, LiteralType } from "@altea/altea/server/runtimeTypes";
import { SymbolLogic } from "@altea/altea/server/symbolLogic";
import { TypeLogic, type TypeCaches } from "@altea/altea/server/typeLogic";
import { markStable, stableValue, type StablePromise } from "@altea/altea/server/stablePromise";
import { regionMemo } from "@altea/altea/server/promiseResolution";
import { OperationLogic } from "@altea/altea/server/operationLogic";
import { registerEntityPackExtension, setEntityPackExtension } from "@altea/altea/server/operationServer";
import { preSaveGates } from "@altea/altea/server/saver";
import { postRetrieveGates } from "@altea/altea/server/linq/Retriever";
import { readTypeGates, retrieveList } from "@altea/altea/server/Database";
import { Transaction, type TransactionUserData } from "@altea/altea/server/connection/transaction";
import { EntityNotFoundException, UnauthorizedAccessException } from "@altea/altea/server/exceptions";
import { Enum } from "@altea/altea/data/enum";
import { AuthMessage } from "../data/AuthMessages";
import { TypeEntity } from "@altea/altea/data/typeEntity";
import { cleanTypeName, getLocation, resolveCleanType } from "@altea/altea/data/registration";
import type { Lite } from "@altea/altea/data/lite";
import { Entity } from "@altea/altea/data/entity";
import type { BaseEntity, PrimaryKey, Type } from "@altea/altea/data/entity";import { toInt } from "@altea/altea/data/basics";
import { AuthLogic, RoleGraph } from "./AuthLogic";
import { MergeStrategy, RoleEntity } from "../data/Role";
import {
    RuleTypeEntity, RuleTypeConditionEntity, RuleTypeConditionEntity_Condition,
    TypeAllowed, TypeAllowedBasic, typeAllowedGet, typeAllowedCreate, typeAllowedDB, typeAllowedUI,
    TypeRulePack, TypeAllowedRule, TypeConditionSymbol, DimensionSummaryModel,
    WithConditionsModel, ConditionRuleModel, typeAllowedExtensionKey,
} from "../data/Rules";
import { isEnumEntityType } from "@altea/altea/data/enumEntity";
import { PartOwnership } from "@altea/altea/server/schema/partOwnership";
import { UserEntity, UserState, UserTypeCondition } from "../data/User";
import { TypeConditionLogic } from "./TypeConditionLogic";
import { WithConditions, ConditionRule, maxBound, minBound, maxDB, maxUI, assertHasConditions } from "./WithConditions";
import { mergeTypeConditions } from "./TypeConditionMerger";
import { buildAuthFilter, authFilterLambda, rebasePartFilter, conditionValueLambda } from "./TypeConditionAlgebra";
import { FilterQueryArgs, findQuerySources, querySourceCtor } from "@altea/altea/server/schema/filterQueryArgs";
import { QueryFilterResult, type QueryFilterOptions } from "@altea/altea/server/schema/entityEvents";
import { computeAllowed, type ComputedCache } from "./AuthCache";
import { section, groupByRole, attrs, conditionsXml, parseEnum, sectionRows, syncRulesScript, conditionedRules, isLegacyPartRule, conditionSymbols, typeReplacementKey, typeConditionReplacementKey, type AuthImportCtx } from "./AuthRulesXml";
import { SafeConsole } from "@altea/altea/server/safeConsole";
import type { SqlPreCommand } from "@altea/altea/server/sync/sqlPreCommand";
import type { AuthExportCtx } from "./AuthLogic";

// Port of Signum.Authorization's Rules/TypeAuthLogic.cs + .Conditions.cs — see port/Auth.md.
//
// A role's access to an entity TYPE, with ROW-LEVEL type conditions: a `WithConditions<TypeAllowed>` — a
// fallback plus ordered condition rules — merged across the role graph by the 2^n TypeConditionMerger,
// and evaluated against a concrete instance LAST-MATCH-WINS by `isAllowedFor`.
//
// Enforcement is two-sided: the SQL row filter compiled by TypeConditionAlgebra and installed on each
// conditioned type’s `EntityEvents.queryFilter`, and the in-memory evaluator. Rules are keyed by TypeEntity
// id and the cache is async. The role default maps the boolean default-allowed to a simple Write / None.

export namespace TypeAuthLogic {
    let started = false;
    // The raw per-role `rules`, the role `graph`, and the merged
    // (role, typeId) → WithConditions memo, all resolved once in the factory and folded SYNCHRONOUSLY
    // thereafter. One instance lives behind the GlobalLazy, reset when a RuleType or Role is saved.
    export class TypeRulesCache {
        private readonly computed: ComputedCache<WithConditions<TypeAllowed>> = new Map();
        constructor(
            private readonly rules: Map<string, Map<PrimaryKey, WithConditions<TypeAllowed>>>,
            readonly graph: RoleGraph,
        ) { }

        /** The full WithConditions<TypeAllowed> for a type id and role. No current role → simple Write. A
         *  Part inherits its ROOT owner's allowance, collapsed to a condition-free scalar (no own rule). */
        getAllowed(typeId: PrimaryKey, caches: TypeCaches, roleKey?: string): WithConditions<TypeAllowed> {
            const rk = roleKey ?? AuthLogic.currentRoleKey();
            if (rk == null)
                return WithConditions.simple(TypeAllowed.Write);
            const ctor = caches.tryGetType(typeId);
            const rootCtor = ctor != null ? parts.root(ctor) : undefined;
            if (rootCtor != null)
                return collapseToScalar(this.getAllowed(caches.typeToId(rootCtor), caches, rk));
            const getDefaultSync = (r: string): WithConditions<TypeAllowed> =>
                WithConditions.simple(this.graph.getDefaultAllowed(r) ? TypeAllowed.Write : TypeAllowed.None);
            return computeAllowed<WithConditions<TypeAllowed>>(rk, typeId, this.rules, mergeType, getDefaultSync, this.computed, this.graph);
        }

        /** The value a role gets for a type with NO explicit rule: the
         *  merge of its direct parents' values, or the role default at a root role. */
        getAllowedBase(typeId: PrimaryKey, caches: TypeCaches, roleKey: string): WithConditions<TypeAllowed> {
            const parents = this.graph.relatedTo(roleKey);
            if (parents.size === 0)
                return WithConditions.simple(this.graph.getDefaultAllowed(roleKey) ? TypeAllowed.Write : TypeAllowed.None);
            return mergeType(this.graph.getMergeStrategy(roleKey), [...parents].map(p => this.getAllowed(typeId, caches, p)));
        }

        /** What the user may actually DO: {@link getAllowed} with the {@link isGloballyReadOnly} freeze applied.
         *  `getAllowed` stays the CONFIGURED value, which the rules screen and the XML export show. */
        getEffectiveAllowed(typeId: PrimaryKey, caches: TypeCaches, roleKey?: string): WithConditions<TypeAllowed> {
            const wc = this.getAllowed(typeId, caches, roleKey);
            const ctor = caches.tryGetType(typeId);
            return ctor != null && isFrozenForCurrentUser(ctor) ? capAtRead(wc) : wc;
        }
    }

    /**
     * Application-wide freeze: every type this returns true for is capped at Read for the current user,
     * whatever the role rules say — saves, unsafe deletes, the metadata blob and the operations follow. A
     * part follows its root owner. Global mode and AuthLogic.disable() are not affected. Being folded into
     * the per-role metadata blob, flipping it at runtime needs that blob invalidated.
     */
    export let isGloballyReadOnly: ((type: Type<Entity>) => boolean) | null = null;

    /**
     * The per-record counterpart of {@link isGloballyReadOnly} — for freezing part of the data. Every
     * operation on such a record is refused except a `forReadonlyEntity` execute, its entity pack says
     * Read, and `isAllowedFor(…, Write)` answers false. It only decides what is OFFERED: the save gate does
     * not consult it, so refusing the write itself is up to whoever sets it.
     */
    export let isEntityReadOnly: ((entity: Entity) => boolean) | null = null;

    export function isFrozenForCurrentUser(ctor: Type<Entity>): boolean {
        const hook = isGloballyReadOnly;
        if (hook == null || !AuthLogic.isEnabled() || AuthLogic.currentRoleKey() == null)
            return false;
        const root = parts.root(ctor);
        return hook(ctor) || (root != null && hook(root));
    }

    export function isEntityReadOnlyForCurrentUser(entity: Entity): boolean {
        const hook = isEntityReadOnly;
        return hook != null && AuthLogic.isEnabled() && AuthLogic.currentRoleKey() != null && hook(entity);
    }

    const capBasicAtRead = (b: TypeAllowedBasic): TypeAllowedBasic => b < TypeAllowedBasic.Read ? b : TypeAllowedBasic.Read;
    const capAtRead = (wc: WithConditions<TypeAllowed>): WithConditions<TypeAllowed> =>
        wc.mapWithConditions(a => typeAllowedCreate(capBasicAtRead(typeAllowedDB(a)), capBasicAtRead(typeAllowedUI(a))));

    let rulesLazy: ResetLazy<TypeRulesCache>;
    /** The two caches a row filter folds its answer from, demanded DURING the bind: cold, `stableValue`
     *  throws PromiseNotLoaded, the enclosing region loads exactly that one and binds again. So a filter can
     *  never quietly proceed without them — the alternative to awaiting is not fail-open, it is re-bind. */
    function foldingCaches(): { rules: TypeRulesCache; caches: TypeCaches } {
        return {
            rules: stableValue(rulesLazy.value()) as TypeRulesCache,
            caches: stableValue(TypeLogic.caches()) as TypeCaches,
        };
    }

    /**
     * The QUERY-AUDITOR verdicts for one table source, demanded the same way — the one thing here that is
     * not a cache. "Has the caller already constrained this type?" is about the query being translated, and
     * answering it reads the database, so it cannot happen in the binder; it happens in the region around
     * it, and the binder is re-run with the answer.
     *
     * MEMOISED per source NODE (and role), which is what makes the promise stable across attempts: the
     * enclosing bind simplifies ONCE, outside the region, so every attempt meets the same node. A WeakMap
     * keyed by it also means the memo dies with the query tree.
     */
    const auditsBySource = new WeakMap<Expression, Map<string, StablePromise<Map<TypeConditionSymbol, LambdaExpression>>>>();

    function auditedConditions(ctor: Type<Entity>, roleKey: string, args: FilterQueryArgs | undefined)
        : Map<TypeConditionSymbol, LambdaExpression> | undefined {
        // Nothing to audit: the common case by far, and it costs one synchronous registry read.
        if (args == null || !TypeConditionLogic.hasQueryAuditorConditions(ctor))
            return undefined;
        // Exactly one source for this type is the auditable case. Several means the query reads it twice and
        // "the caller already constrained it" has no single answer, so the verdict stays unresolved — which
        // the algebra reads as "not satisfied". (Signum audits once per type and reaches the same place.)
        if (findQuerySources(args.fullQuery).filter(s => querySourceCtor(s) === ctor).length !== 1)
            return undefined;

        let byRole = auditsBySource.get(args.baseQuery);
        if (byRole == null)
            auditsBySource.set(args.baseQuery, byRole = new Map());
        const key = `${roleKey}|${ctor.name}`;
        let audit = byRole.get(key);
        // A source reached through a quoted member is a NEW node on every attempt, so the node memo alone
        // would hand each attempt a new promise that never settles; within one region the same query text
        // gets the same audit.
        if (audit == null)
            byRole.set(key, audit = regionMemo(`TypeAuthLogic.audit|${key}|${args.baseQuery.toString()}`,
                () => markStable(TypeConditionLogic.auditQueryConditions(ctor, args))));
        return stableValue(audit) as Map<TypeConditionSymbol, LambdaExpression>;
    }
    // The schema's part ownership (core altea's PartOwnership), taken at initialize. A Part inherits its
    // root's allowance, so it never gets its own rule and never shows in the grid. Keyed by CTOR (not
    // typeId) because initialize also runs BEFORE generation, when a brand-new Part type has no TypeEntity
    // id yet; the id lookups are deferred to runtime (getAllowed), by when the caches are fully loaded.
    let parts = PartOwnership.empty;

    // Per-dimension access-summary providers (property/operation/query), registered by each dimension
    // logic at start (they already import TypeAuthLogic, so this avoids a back-import cycle). Each returns
    // the role's min/max allowance RANK over that dimension's rules for a type, or undefined if none.
    // `slice`: one condition set's values rather than the fallback's (queries have no conditions and ignore it).
    type SummaryFn = (typeName: string, roleKey: string, slice?: readonly TypeConditionSymbol[]) => Promise<{ min: number; max: number } | undefined>;
    const summaryProviders: { properties?: SummaryFn; operations?: SummaryFn; queries?: SummaryFn } = {};
    export function registerDimensionSummary(kind: "properties" | "operations" | "queries", fn: SummaryFn): void {
        summaryProviders[kind] = fn;
    }

    export function isStarted(): boolean {
        return started;
    }

    export function start(sb: SchemaBuilder): void {
        if (started)
            return;
        started = true;
        // NO `withQuery()`: the rule ADMIN is a purpose-built page, not a SearchControl — and a Signum
        // database has no `basics.query` row for RuleType either.
        sb.include(RuleTypeEntity);
        // Type conditions: seed the TypeConditionSymbol table + register the framework predicates
        TypeConditionLogic.start(sb);
        TypeConditionLogic.registerCompile(UserTypeCondition.DeactivatedUsers, UserEntity, q(u => u.state === UserState.Deactivated));
        // Cache the rules + merged values,
        // resetting when a RuleType or Role is saved. (setTypeRulePack also resets explicitly for its deletes.)
        // globalLazy runs the factory in ExecutionMode.global, so its RuleType read is ungated — no explicit
        // Disable, and no re-entry into the row-filter provider during the load.
        rulesLazy = sb.globalLazy(async () => new TypeRulesCache(await loadRules(), await AuthLogic.roleGraph()),
            { invalidateWith: [RuleTypeEntity, RoleEntity] });
        AuthLogic.invalidateBlobWith(rulesLazy);   // the blob is filtered per role, so a rule change stales it
        AuthLogic.registerXmlExporter(exportXml);
        AuthLogic.registerXmlImporter(importXml);
        // Enforcement. The save gate is installed now; the row-read FILTER goes on each CONDITIONED type's
        // EntityEvents.queryFilter so the LINQ binder applies it to EVERY query (retrieve, dynamic query,
        // navigation). The binder is sync, but the filter is not starved: it DEMANDS what it needs while
        // binding (the rules and type caches, the auditor verdicts for its own source) and the region around
        // the bind loads it and binds again. The per-type hooks are installed in a schema.initializing hook —
        // only once ALL conditions are registered (app conditions register after this start).
        preSaveGates.push(authSaveGate);
        postRetrieveGates.push(authRetrieveGate);
        readTypeGates.push(assertTypeReadable);
        // The contextual menu of a SearchControl
        // asks whether ANY of the selected rows is read-only for this role, and hides the operations that
        // would fail anyway. altea core owns the seam (OperationLogic.onAnyReadonly); this is its one filler.
        OperationLogic.onAnyReadonly(anySelectedReadonly);
        // The blob's maxTypeAllowed is per TYPE; this is the answer for THIS row (its conditions, a
        // per-record freeze), so a row readable-only under a condition opens read-only.
        registerEntityPackExtension(async pack => {
            if (AuthLogic.currentRoleKey() == null || !AuthLogic.isEnabled())
                return;
            const entity = pack.entity as Entity;
            const caches = await TypeLogic.caches();
            const typeId = caches.tryTypeToId(entity.getType());
            if (typeId == null)
                return;
            const typeAllowed =
                entity.isNew ? Math.min(await maxTypeAllowedUI(typeId), isEntityReadOnlyForCurrentUser(entity) ? TypeAllowedBasic.Read : TypeAllowedBasic.Write) as TypeAllowedBasic :
                await isAllowedFor(entity, TypeAllowedBasic.Write, true) ? TypeAllowedBasic.Write :
                await isAllowedFor(entity, TypeAllowedBasic.Read, true) ? TypeAllowedBasic.Read :
                TypeAllowedBasic.None;
            setEntityPackExtension(pack, typeAllowedExtensionKey, typeAllowed);
        });
        sb.schema.initializing.push(() => {
            for (const ctor of TypeConditionLogic.types())
                sb.schema.entityEvents(ctor as Type<Entity>).queryFilter.push(authQueryFilterHook);
            // Part ownership (structural — throws on a forbidden multi-owner Part).
            parts = sb.schema.partOwnership;
            // Signum's PreUnsafeDelete → OnIsWriting: a frozen type is not deleted set-based either.
            for (const ctor of sb.schema.tables.keys())
                sb.schema.entityEvents(ctor).preUnsafeDelete.push(() => {
                    if (isFrozenForCurrentUser(ctor))
                        throw new UnauthorizedAccessException(AuthMessage.NotAuthorizedTo01.niceToString(
                            Enum.niceName(TypeAllowedBasic, TypeAllowedBasic.Write), ctor.niceName()));
                });
            // Standalone-part row security: for each back-reference Part whose ROOT is conditioned, install a
            // queryFilter that rebases the root's TypeCondition onto the Part via its back-reference chain, so
            // a direct `table(Part)` query is restricted exactly as the root is. Only conditioned roots matter
            // (an unconditioned root's Read is a plain scalar — no per-row predicate to rebase). Via-owner
            // access never reaches it: the owner's collection projection bypasses the queryFilter marker.
            const conditioned = new Set(TypeConditionLogic.types());
            for (const [partCtor, chain] of parts.allChains()) {
                const rootCtor = parts.root(partCtor);
                if (rootCtor != null && conditioned.has(rootCtor) && chain.length > 0)
                    sb.schema.entityEvents(partCtor as Type<Entity>).queryFilter.push(partAuthQueryFilterHook(rootCtor, chain));
            }
            // Retrieve-time DB-only TypeCondition fill: register
            // ONE additional binding per DB-only condition on each conditioned type, so the LINQ binder folds
            // the condition's boolean straight into the retrieval SELECT (0 extra queries) and the projector
            // caches it per row — letting a later SYNCHRONOUS inTypeCondition (the property serializer, an
            // in-memory row check) read it. In-memory (registerCompile) conditions evaluate live and need no
            // binding, so the common all-registerCompile case registers nothing. The lambda is built per
            // query, for the running request's user, and only when authorization applies to it (Signum's
            // TypeConditionsForBinding: auth enabled, not global, a role).
            for (const ctor of TypeConditionLogic.types()) {
                const elementType = new ClassType(ctor);
                const specs = sb.schema.entityEvents(ctor as Type<Entity>).additionalBindings;
                for (const tc of TypeConditionLogic.conditionsFor(ctor)) {
                    if (TypeConditionLogic.hasSyncInMemoryCondition(ctor, tc))
                        continue;
                    // A QUERY-AUDITOR condition has no predicate to fold into the SELECT: its answer is
                    // about the caller's query, not the row. Its per-instance value comes from
                    // fillTypeConditions instead (see TypeConditionLogic).
                    if (TypeConditionLogic.isQueryAuditor(ctor, tc))
                        continue;
                    specs.push({
                        valueLambda: () => AuthLogic.isEnabled() && AuthLogic.currentRoleKey() != null && roleUsesCondition(ctor, tc)
                            ? conditionValueLambda(ctor, elementType, tc)
                            : undefined,
                        set: (e, v) => TypeConditionLogic.setCached(e as Entity, tc, v === true || v === 1),
                    });
                }
                // The same values for rows a CACHE served: the cache never ran the SELECT those bindings
                // ride on. One fill query for the batch, under the same "does this role use one" rule —
                // the counterpart of Signum's InTypeCondition, which fills a cached entity on demand.
                const bound = TypeConditionLogic.conditionsFor(ctor).filter(tc =>
                    !TypeConditionLogic.hasSyncInMemoryCondition(ctor, tc) && !TypeConditionLogic.isQueryAuditor(ctor, tc));
                if (bound.length > 0)
                    sb.schema.entityEvents(ctor as Type<Entity>).retrievedFromCache.push(async entities => {
                        if (!AuthLogic.isEnabled() || AuthLogic.currentRoleKey() == null)
                            return;
                        const caches = await TypeLogic.caches();
                        const typeId = caches.tryTypeToId(ctor);
                        if (typeId == null)
                            return;
                        const used = (await rulesLazy.value()).getAllowed(typeId, caches).conditionRules
                            .some(cr => cr.typeConditions.some(c => bound.some(tc => c === tc || c.key === tc.key)));
                        if (used)
                            await TypeConditionLogic.fillTypeConditions(entities);
                    });
            }
        });
    }

    /**
     * Per selected TYPE: fully writable → no; nothing above Read → yes; otherwise the CONDITIONS decide,
     * counted in SQL. SET-BASED on purpose: a role WITH conditions on a type is the normal case, not the
     * exception, so "one query per selected row" would cost a per-right-click query per selected row.
     *
     * The row filter cannot be suppressed for a single query — which is what Signum's
     * `DisableQueryFilter()` buys it — so the READ filter applies to this count as well. It
     * changes nothing for the caller — the lites come from a search that was already read-filtered, so every
     * row of the selection is readable — but a hand-built lite of an unreadable row would be counted as
     * writable rather than as read-only.
     */
    async function anySelectedReadonly(lites: Lite<Entity>[]): Promise<boolean> {
        if (!AuthLogic.isEnabled() || AuthLogic.currentRoleKey() == null)
            return false;

        const byType = new Map<Type<Entity>, Lite<Entity>[]>();
        for (const lite of lites) {
            const ctor = lite.entityType as Type<Entity>;
            let group = byType.get(ctor);
            if (group == null) byType.set(ctor, group = []);
            group.push(lite);
        }

        const caches = await TypeLogic.caches();
        const rules = await rulesLazy.value();
        for (const [ctor, group] of byType) {
            const wc = rules.getEffectiveAllowed(caches.typeToId(ctor), caches);
            if (minBound(wc, true) >= TypeAllowedBasic.Write)
                continue;
            if (maxBound(wc, true) <= TypeAllowedBasic.Read)
                return true;
            // The conditions decide row by row, so ASK THE DATABASE: compile the role's rules into the same
            // boolean predicate the row filter is made of, at the WRITE level, and count the selected rows
            // that fail it: one `SELECT COUNT(*) … WHERE id IN (…) AND NOT(<algebra>)`.
            // Built at expression level because `Query.count` takes a `Quoted` (a lambda the transformer
            // stamped at BUILD time) and this predicate only exists at runtime; the CallExpression below is
            // what that method builds anyway.
            const ids = group.map(l => l.id);
            const qry = table(ctor).filter(q((e: Entity) => ids.includes(e.id)));
            const writable = buildAuthFilter(ctor, qry.elementType, wc, TypeAllowedBasic.Write, true);
            if (writable === "all")
                continue;
            if (writable === "none")
                return true;

            const notWritable = new LambdaExpression(writable.parameters, new UnaryExpression("!", writable.body));
            const count = new CallExpression(
                new PropertyExpression(qry.expression, "count"), [notWritable], LiteralType.number);

            if ((await qry.translator.execute(count) as number) > 0)
                return true;
        }
        return false;
    }

    /** True for a Part that inherits its owner's rules (hidden from the Type-Auth grid). */
    export function isInheritedPart(typeId: PrimaryKey, caches: TypeCaches): boolean {
        const ctor = caches.tryGetType(typeId);
        return ctor != null && parts.isPart(ctor);
    }

    /** The transitive owned-part closure for an OWNER type. Parts are real entities here and never appear
     *  in the Type-Auth grid. Returns [ownerCleanName, ...partCleanNames],
     *  parts ordered by ownership DEPTH then name, so a per-type dimension drill-in (property/operation/
     *  query) can render one rule table per type in the SAME modal (storage stays per-type). A type that
     *  owns no parts returns just [ownerCleanName]. Only parts with a TypeEntity row are listed (see
     *  PartOwnership.parts): a legacy-mode Signum MList row has no rules of its own to edit. */
    export function ownedPartClosure(ownerTypeName: string): string[] {
        const owner = resolveCleanType(ownerTypeName);
        return [ownerTypeName, ...(owner != null ? parts.parts(owner) : []).map(cleanTypeName)];
    }

    // A Part's inherited allowance = its root owner's, COLLAPSED to a condition-free scalar (the role's best
    // case on the root). Safe because row-level gating already happened at the owner: a Part is reached only
    // through its (already-filtered) owner, so it needs no conditions of its own — and collapsing avoids
    // evaluating the root's owner-predicate against a Part instance (which it isn't).
    function collapseToScalar(rootWC: WithConditions<TypeAllowed>): WithConditions<TypeAllowed> {
        return WithConditions.simple(typeAllowedCreate(maxDB(rootWC), maxUI(rootWC)));
    }

    // Row-read filter, installed on each conditioned type's EntityEvents.queryFilter, and run by the binder
    // when it meets THAT table source. Synchronous, like every queryFilter hook — and self-sufficient: it
    // demands the caches it folds the role's allowance from, and the auditor verdicts for this source, so a
    // query pays for the types it actually reads. Nothing is resolved in advance for it any more.
    /**
     * Signum's TypeConditionsForBinding: a retrieve-time condition column is bound only for the conditions
     * the current role's rules for that type actually name. A role with no condition rules on the type
     * (a super user with a plain Write) gets no column, so no per-row condition subquery runs for it.
     * Property and operation condition rules are keyed by the type's own condition rules, so the type rules
     * are the complete set. Read during the bind, like the row filter (a cold cache re-binds).
     */
    function roleUsesCondition(ctor: Type<Entity>, tc: TypeConditionSymbol): boolean {
        const { rules, caches } = foldingCaches();
        const typeId = caches.tryTypeToId(ctor);
        if (typeId == null)
            return false;
        return rules.getAllowed(typeId, caches).conditionRules.some(cr => cr.typeConditions.some(c => c === tc || c.key === tc.key));
    }

    // Signum's TypeAuthLogic_FilterQuery: the SQL predicate AND its in-memory twin
    // (`e => e.IsAllowedFor(tab, ui, args)`), which a CACHED type's retrieve applies to the rows the cache
    // served. It evaluates the same rules, for the same role, as the WHERE; a DB-only condition the role
    // uses is normally filled already (retrievedFromCache), else isAllowedFor fills it, as Signum's
    // InTypeCondition does.
    function authQueryFilterHook(ctx: QueryFilterOptions): QueryFilterResult | undefined {
        if (isQueryFilterDisabled())
            return undefined;
        const rk = AuthLogic.currentRoleKey();
        if (rk == null || !AuthLogic.isEnabled())
            return undefined;
        const { rules, caches } = foldingCaches();
        const typeId = caches.tryTypeToId(ctx.ctor);
        if (typeId == null)
            return undefined;
        const lambda = authFilterLambda(
            buildAuthFilter(ctx.ctor, ctx.elementType, rules.getAllowed(typeId, caches, rk),
                TypeAllowedBasic.Read, true, auditedConditions(ctx.ctor, rk, ctx.args)),
            ctx.elementType);
        if (lambda == null)
            return undefined;
        return new QueryFilterResult(lambda, e => isAllowedFor(e, TypeAllowedBasic.Read, true, rk));
    }

    // Standalone-part row filter (installed per back-reference Part in `start`): rebase the ROOT owner's
    // Read filter onto the Part by navigating the back-reference `chain` up to the root, so a direct
    // `table(Part)` query is restricted exactly as the root is. SYNCHRONOUS, like authQueryFilterHook —
    // reads the same async-resolved ConditionsByType for the ROOT's id. No root entry (auth off / no role)
    // or the root reduces to "all" → no filter.
    function partAuthQueryFilterHook(rootCtor: Type<Entity>, chain: readonly string[]) {
        return (ctx: QueryFilterOptions): LambdaExpression | undefined => {
            if (isQueryFilterDisabled())
                return undefined;
            const rk = AuthLogic.currentRoleKey();
            if (rk == null || !AuthLogic.isEnabled())
                return undefined;
            // A root with no conditions is the same "no filter" answer it always was.
            if (TypeConditionLogic.conditionsFor(rootCtor).length === 0)
                return undefined;
            const { rules, caches } = foldingCaches();
            const rootTypeId = caches.tryTypeToId(rootCtor);
            if (rootTypeId == null)
                return undefined;
            // The audit is about the ROOT's own sources, and this query's source is the PART — so there is
            // none to give it (the same answer the root got when it was not in the query at all).
            const rootFilter = buildAuthFilter(rootCtor, new ClassType(rootCtor),
                rules.getAllowed(rootTypeId, caches, rk), TypeAllowedBasic.Read, true, undefined);
            return rebasePartFilter(rootFilter, ctx.elementType, chain);
        };
    }

    // ---- The Write check, at PRE-COMMIT ------------------------------------------------------------------
    //
    // Signum's TypeAuthLogic.Schema_Saving (TypeAuthLogic.cs) + Schema_Saving_Instance / Transaction_
    // PreRealCommit (TypeAuthLogic.Conditions.cs). The Saving seam only COLLECTS the conditioned entities a
    // role saves — created ones and modified ones apart, in the transaction's user data — and registers ONE
    // pre-commit handler; the check itself runs just before the real COMMIT, after every write of the
    // transaction, inside `inSaveScope` (Signum's `OnInSave()`), against the database as it is then. That is
    // what lets a DB-only condition that joins to other rows — or to the row itself — answer for a NEW row:
    // the row exists by then. A refusal throws from the pre-commit handler, so the whole transaction rolls
    // back.
    //
    // A modified entity is checked twice, as in Signum: BEFORE (the row as committed, read on a transaction
    // of its own — `Transaction.ForceNew`, which a snapshot-isolated database answers without waiting on
    // this transaction's locks) and AFTER (in this transaction, with its writes). The first stops a role
    // from taking over a row it could not write by changing it INTO its conditions; the second from moving a
    // row OUT of them. A created entity is checked after only.
    //
    // Scoped, as altea's gate has always been, to conditioned types where the role CAN write some rows (max
    // DB >= Write): a type the role cannot write at all is an operation-auth concern here (Signum refuses it
    // in Schema_Saving), so a self-service save on a Read-only type is not blocked. A type the role writes
    // unconditionally (min DB >= Write) is not collected (Signum: `requested <= min`). No current role,
    // authorization disabled or global mode → nothing is collected; a save made while the check runs
    // (inSave) is not collected either (Signum's `!inSave.Value`).

    const CreatedKey = "TypeAuthLogic.Created";
    const ModifiedKey = "TypeAuthLogic.Modified";
    const RegisteredKey = "TypeAuthLogic.PreRealCommitRegistered";

    /** One entity to check at pre-commit, with the role that saved it. */
    interface PendingWriteCheck {
        readonly entity: Entity;
        readonly roleKey: string;
    }

    async function authSaveGate(entities: Entity[]): Promise<void> {
        if (TypeConditionLogic.isInSave())
            return;
        const rk = AuthLogic.currentRoleKey();
        if (rk == null || !AuthLogic.isEnabled())
            return;
        // Unlike a Read rule, the freeze blocks every write — created or modified, conditioned or not, at save
        // time: it is not a role's self-service boundary.
        for (const e of entities)
            if (isFrozenForCurrentUser(e.getType()))
                throw new UnauthorizedAccessException(e.isNew
                    ? AuthMessage.NotAuthorizedTo01.niceToString(Enum.niceName(TypeAllowedBasic, TypeAllowedBasic.Write), e.getType().niceName())
                    : AuthMessage.NotAuthorizedTo0The1WithId2.niceToString(Enum.niceName(TypeAllowedBasic, TypeAllowedBasic.Write), e.getType().niceName(), String(e.id)));
        const caches = await TypeLogic.caches();
        const rules = await rulesLazy.value();
        for (const e of entities) {
            const ctor = e.getType();
            if (TypeConditionLogic.conditionsFor(ctor).length === 0)
                continue;
            const wc = rules.getAllowed(caches.typeToId(ctor), caches, rk);
            if (maxBound(wc, false) < TypeAllowedBasic.Write)
                continue;
            if (minBound(wc, false) >= TypeAllowedBasic.Write)
                continue;
            collectForPreRealCommit(e, rk);
        }
    }

    const pendingOf = (userData: TransactionUserData, key: string): PendingWriteCheck[] | undefined =>
        userData[key] as PendingWriteCheck[] | undefined;

    const isCreatedOrModified = (userData: TransactionUserData, e: Entity): boolean =>
        (pendingOf(userData, ModifiedKey)?.some(c => c.entity === e) ?? false) ||
        (pendingOf(userData, CreatedKey)?.some(c => c.entity === e) ?? false);

    // Signum's Schema_Saving_Instance. The role is the one that SAVED the entity — Signum reads
    // RoleEntity.Current again at commit, which is the same one within a request; a commit that ran outside
    // the saver's user scope would otherwise check nothing (no role → allowed).
    function collectForPreRealCommit(e: Entity, roleKey: string): void {
        const userData = Transaction.userData();
        if (e.isNew) {
            const created = (userData[CreatedKey] ??= []) as PendingWriteCheck[];
            if (created.some(c => c.entity === e))
                return;
            created.push({ entity: e, roleKey });
        } else {
            if (isCreatedOrModified(Transaction.topParentUserData(), e) || isCreatedOrModified(userData, e))
                return;
            ((userData[ModifiedKey] ??= []) as PendingWriteCheck[]).push({ entity: e, roleKey });
        }
        // Signum's `PreRealCommit -= …; PreRealCommit += …`: one handler per transaction. It forgets the
        // registration when it runs, so an entity saved by a LATER pre-commit handler registers it again.
        if (userData[RegisteredKey] !== true) {
            userData[RegisteredKey] = true;
            Transaction.preRealCommit(checkAtPreRealCommit);
        }
    }

    /** Signum's `TypeAuthLogic.RemovePreRealCommitChecking`: drop an entity from the pending Write check of
     *  the current transaction (e.g. one created and deleted again in it). */
    export function removePreRealCommitChecking(entity: Entity): void {
        const userData = Transaction.userData();
        for (const key of [CreatedKey, ModifiedKey]) {
            const list = pendingOf(userData, key);
            const i = list?.findIndex(c => c.entity === entity) ?? -1;
            if (i >= 0)
                list!.splice(i, 1);
        }
    }

    // Signum's Transaction_PreRealCommit. `dic` is the user data of the transaction that collected (a
    // savepoint's own, handed to the parent with its handler when the savepoint is released).
    async function checkAtPreRealCommit(dic: TransactionUserData): Promise<void> {
        delete dic[RegisteredKey];
        await TypeConditionLogic.inSaveScope(async () => {
            const modified = pendingOf(dic, ModifiedKey);
            if (modified != null && modified.length > 0) {
                await Transaction.forceNew(() => assertWritable(modified, true));
                await assertWritable(modified, false);
            }
            const created = pendingOf(dic, CreatedKey);
            if (created != null && created.length > 0)
                await assertWritable(created, false);
        });
        // Signum then FILLS the created entities' conditions (FillTypeConditionsImp over
        // TypeConditionsForBinding), so an entity saved — and never read back — still answers InTypeCondition:
        // the response of the operation that created it serializes it, and property auth asks. Unlike Signum,
        // which fills them still inside OnInSave (so a condition written `inSave() || …` is stored as true for
        // every user), this runs OUTSIDE the save scope: the stored value is the entity's real answer.
        const created = pendingOf(dic, CreatedKey);
        if (created != null && created.length > 0)
            await fillCreatedTypeConditions(created);
    }

    /**
     * Signum's `FillTypeConditions`, for every stored entity among `modifiables` that has no condition
     * values yet: one query per type. Signum calls it from `InTypeCondition` when a value is missing — an
     * entity read in global mode (no retrieve binding then), or saved earlier in the request — and blocks
     * on the query there. The serializer here is synchronous, so the response is filled before it is
     * written (PropertyAuthLogic's `prepare`). The conditions are Signum's TypeConditionsForBinding: those
     * the role's type rules name; an entity filled already is skipped by fillTypeConditions itself.
     */
    export async function fillMissingTypeConditions(modifiables: Iterable<BaseEntity>): Promise<void> {
        if (!AuthLogic.isEnabled() || AuthLogic.currentRoleKey() == null)
            return;
        const byType = new Map<Type<Entity>, Entity[]>();
        for (const m of modifiables) {
            if (!(m instanceof Entity) || m.isNew || m.id == null)
                continue;
            const ctor = m.getType();
            if (!TypeConditionLogic.hasDbOnlyConditions(ctor) || TypeConditionLogic.typeConditionsOf(m) != null)
                continue;
            const list = byType.get(ctor) ?? [];
            byType.set(ctor, list);
            list.push(m);
        }
        if (byType.size === 0)
            return;
        const caches = await TypeLogic.caches();
        const rules = await rulesLazy.value();
        for (const [ctor, entities] of byType) {
            const typeId = caches.tryTypeToId(ctor);
            if (typeId == null)
                continue;
            // The REGISTERED symbols, matched by key as roleUsesCondition does: a rule's symbol may be
            // another instance of the same condition.
            const used = rules.getAllowed(typeId, caches).conditionRules.flatMap(cr => cr.typeConditions);
            const conditions = TypeConditionLogic.conditionsFor(ctor).filter(tc => used.some(c => c === tc || c.key === tc.key));
            if (conditions.length > 0)
                await TypeConditionLogic.fillTypeConditions(entities, conditions);
        }
    }

    async function fillCreatedTypeConditions(created: readonly PendingWriteCheck[]): Promise<void> {
        const caches = await TypeLogic.caches();
        const rules = await rulesLazy.value();
        const byType = new Map<Type<Entity>, Entity[]>();
        for (const { entity } of created) {
            const ctor = entity.getType();
            if (entity.id == null || !TypeConditionLogic.hasDbOnlyConditions(ctor))
                continue;
            const list = byType.get(ctor) ?? [];
            byType.set(ctor, list);
            list.push(entity);
        }
        for (const [ctor, entities] of byType) {
            const typeId = caches.tryTypeToId(ctor);
            if (typeId == null)
                continue;
            // Signum's TypeConditionsForBinding: only when the role's rules for the type name a condition.
            if (rules.getAllowed(typeId, caches).conditionRules.length > 0)
                await TypeConditionLogic.fillTypeConditions(entities);
        }
    }

    /**
     * Signum's `TypeAuthLogic.InSave`: true while the pre-commit Write check evaluates the conditions of the
     * entities saved in the transaction. A condition reads it as a plain call — `TypeAuthLogic.inSave() || …`
     * — which the query converter folds to a constant, as Signum's partial evaluator does with the static
     * property.
     */
    export function inSave(): boolean {
        return TypeConditionLogic.isInSave();
    }

    // Signum's `using (TypeAuthLogic.DisableQueryFilter())`: `fn` runs without the Read type-auth row filter
    // (TypeAuthLogic_FilterQuery returns null), for every query it binds — sub-queries and the dynamic query's
    // own filters / orders included. Only the row filter: the save gate and isAllowedFor still apply, and
    // other queryFilters (isolation) are untouched. Unlike `.disableQueryFilter()` on a query, which drops
    // every queryFilter under that one source. Backed by an AsyncLocalStorage, so it holds across awaits.
    const queryFilterDisabledStorage = new AsyncLocalStorage<boolean>();
    export function withQueryFilterDisabled<R>(fn: () => R): R {
        return queryFilterDisabledStorage.run(true, fn);
    }
    export function isQueryFilterDisabled(): boolean {
        return queryFilterDisabledStorage.getStore() === true;
    }

    // Signum's AssertAllowed(ids, Write), per (type, role): asked of the DATABASE, as Signum does, with the
    // role's rules compiled into the row filter's own predicate — no entity is loaded and nothing is stored
    // on one, so an answer given "in save" cannot outlive the check. `before` runs on a transaction of its
    // own (the rows as committed), otherwise in this one, with its writes. A missing row is Signum's
    // EntityNotFoundException. A QUERY-AUDITOR condition has no caller query to audit here, so it counts as
    // not satisfied, as the row filter counts an unresolved one.
    async function assertWritable(checks: readonly PendingWriteCheck[], before: boolean): Promise<void> {
        const groups = new Map<Type<Entity>, Map<string, Entity[]>>();
        for (const { entity, roleKey } of checks) {
            const ctor = entity.getType();
            const byRole = groups.get(ctor) ?? new Map<string, Entity[]>();
            groups.set(ctor, byRole);
            const list = byRole.get(roleKey) ?? [];
            byRole.set(roleKey, list);
            list.push(entity);
        }
        for (const [ctor, byRole] of groups) {
            for (const [rk, saved] of byRole) {
                const ids = [...new Set(saved.map(e => e.id!))];
                const caches = await TypeLogic.caches();
                const wc = (await rulesLazy.value()).getEffectiveAllowed(caches.typeToId(ctor), caches, rk);
                // Ungated, as Signum's `using (DisableQueryFilter())`: the READ filter must not hide a row
                // from its own write check.
                await ExecutionMode.global(async () => {
                    const qry = table(ctor).filter(q((e: Entity) => ids.includes(e.id)));
                    const found = await qry.map(q(e => e.id)).toArray() as PrimaryKey[];
                    const foundIds = new Set(found.map(String));
                    const missing = ids.filter(id => !foundIds.has(String(id)));
                    if (missing.length > 0)
                        throw new EntityNotFoundException(ctor, missing);

                    // The role's rules at the Write level as ONE predicate, the row filter's own algebra:
                    // `TypeAuthLogic.inSave()` in a condition folds to `true` while it translates.
                    const writable = buildAuthFilter(ctor, qry.elementType, wc, TypeAllowedBasic.Write, false);
                    if (writable === "all")
                        return;
                    const denied = writable === "none" ? ids : await deniedIds(ctor, ids, writable);
                    if (denied.length > 0)
                        throw new UnauthorizedAccessException(AuthMessage.NotAuthorizedTo0The1WithId2.niceToString(
                            Enum.niceName(TypeAllowedBasic, TypeAllowedBasic.Write),
                            denied.length === 1 ? ctor.niceName() : ctor.nicePluralName(),
                            denied.map(String).join(", ")) + " — denied by a type condition");
                });
            }
        }
    }

    // The ids among `ids` that fail `writable`: one COUNT of the failing rows, and only when there are any,
    // one query per id to name them (the refusal is the rare path; naming is what Signum's message does).
    async function deniedIds(ctor: Type<Entity>, ids: PrimaryKey[], writable: LambdaExpression): Promise<PrimaryKey[]> {
        const notWritable = new LambdaExpression(writable.parameters, new UnaryExpression("!", writable.body));
        const qry = table(ctor).filter(q((e: Entity) => ids.includes(e.id)));
        const failing = await qry.translator.execute(
            new CallExpression(new PropertyExpression(qry.expression, "count"), [notWritable], LiteralType.number)) as number;
        if (failing === 0)
            return [];
        const denied: PrimaryKey[] = [];
        for (const id of ids) {
            const one = table(ctor).filter(q((e: Entity) => e.id == id));
            const some = new CallExpression(new PropertyExpression(one.expression, "some"), [notWritable], LiteralType.boolean);
            if (await one.translator.execute(some) === true)
                denied.push(id);
        }
        return denied;
    }

    // Read gate: deny retrieving a type the current role cannot Read
    // at all (max DB access < Read). No current role / auth off / global mode → no gate (AuthLogic.isEnabled
    // folds in ExecutionMode.global, so the cache-load's internal reads are ungated). Checked ONCE per
    // distinct type — every row of a type shares the type-read bound; per-row TypeConditions are enforced by
    // the queryFilter, not here. A type not registered in TypeLogic (enum side-table / view) is not
    // type-auth-gated, so it is skipped.
    async function authRetrieveGate(entities: Entity[]): Promise<void> {
        const checked = new Set<Type<Entity>>();
        for (const e of entities) {
            const ctor = e.getType();
            if (checked.has(ctor))
                continue;
            checked.add(ctor);
            await assertTypeReadable(ctor);
        }
    }

    // The per-TYPE half of the gate above, on its own because the reading of a row is not always the
    // materialising of an entity: a lite PROJECTION (Database.toStrings, naming the lites a url filter or
    // a pasted list carries) reads the display string without ever building one, so it has no entity to
    // hand `authRetrieveGate` and asks by type instead. A CONDITIONED type passes here on its most
    // permissive branch — the per-row half is the queryFilter's, as it is for every other query.
    async function assertTypeReadable(ctor: Type<Entity>): Promise<void> {
        const rk = AuthLogic.currentRoleKey();
        if (rk == null || !AuthLogic.isEnabled())
            return;
        const caches = await TypeLogic.caches();
        let typeId: PrimaryKey;
        try { typeId = caches.typeToId(ctor); } catch { return; }
        const wc = (await rulesLazy.value()).getAllowed(typeId, caches, rk);
        if (maxBound(wc, false) < TypeAllowedBasic.Read)
            throw new UnauthorizedAccessException(`Not authorized to retrieve ${ctor.name}`);
    }

    // Explicit reset (for setTypeRulePack, whose deletes don't fire the `saved` event the GlobalLazy
    // listens to). Saves are auto-handled by the GlobalLazy's invalidateWith.
    export function invalidate(): void {
        rulesLazy?.reset();
    }

    // Build the raw per-role rules from the DB (the GlobalLazy factory — caching/invalidation is the lazy's job).
    async function loadRules(): Promise<Map<string, Map<PrimaryKey, WithConditions<TypeAllowed>>>> {
        const caches = await TypeLogic.caches();
        const rows = (await table(RuleTypeEntity).toArray()).filter(r => !isLegacyPartRule(r.resource.id, caches));
        // id -> the shared (interned) TypeConditionSymbol, to resolve each condition row's Lite reference.
        const symbolById = new Map((await SymbolLogic.cache(TypeConditionSymbol)).symbols().map(s => [String(s.id), s]));
        const map = new Map<string, Map<PrimaryKey, WithConditions<TypeAllowed>>>();
        for (const row of rows) {
            const roleKey = row.role.key();
            let inner = map.get(roleKey);
            if (inner == null) { inner = new Map(); map.set(roleKey, inner); }
            inner.set(row.resource.id, toWithConditions(row, symbolById));
        }
        return map;
    }

    // A persisted RuleTypeEntity (fallback + its owned condition rows) → the immutable runtime value. The
    // condition rows are ordered by their `order` column; each row's symbol set
    // resolves its Lite<TypeConditionSymbol> references back to the shared symbol instances.
    function toWithConditions(row: RuleTypeEntity, symbolById: Map<string, TypeConditionSymbol>): WithConditions<TypeAllowed> {
        const conditionRules = [...row.conditionRules]
            .orderBy(a => a.rowOrder)
            .map(cr => new ConditionRule<TypeAllowed>(
                assertHasConditions(cr.conditions, `RuleTypeConditionEntity ${String(cr.id)} of '${row.resource.toString()} for ${row.role.toString()}'`).map(c => {
                    const s = symbolById.get(String(c.symbol.id));
                    if (s == null) throw new Error(`TypeConditionSymbol id ${String(c.symbol.id)} is not registered`);
                    return s;
                }),
                cr.allowed));
        return new WithConditions<TypeAllowed>(row.fallback, conditionRules);
    }

    const mergeType = (strategy: MergeStrategy, baseValues: WithConditions<TypeAllowed>[]): WithConditions<TypeAllowed> =>
        mergeTypeConditions(strategy, baseValues);

    /** The loaded type-rule cache — awaited by dimensions that fold over
     *  the type allowance synchronously (property ceilings, query/operation type-based defaults) and by the
     *  serialization-auth context. */
    export function rulesCache(): Promise<TypeRulesCache> {
        return rulesLazy.value();
    }

    /** The type's configured type-condition SETS for a role (each an AND-ed TypeConditionSymbol set), from
     *  the role's merged type rule condition rows. These are the selectable "slices" in the property /
     *  operation rule editors. Empty when the type / role
     *  has no condition rules. (A Part collapses to a scalar with no conditions → empty; a part's property
     *  rules are edited on the Fallback slice only.) */
    export async function conditionSetsForType(typeId: PrimaryKey, roleKey?: string): Promise<TypeConditionSymbol[][]> {
        const wc = (await rulesLazy.value()).getAllowed(typeId, await TypeLogic.caches(), roleKey);
        return wc.conditionRules.map(cr => [...cr.typeConditions]);
    }

    /** The role's coarse MAX UI-read allowance for a type —
     *  None/Read/Write. Shipped per type in the reflection blob so the client can render a `None` type's
     *  EntityLink as text (not a link). */
    export async function maxTypeAllowedUI(typeId: PrimaryKey, roleKey?: string): Promise<TypeAllowedBasic> {
        return maxBound((await rulesLazy.value()).getEffectiveAllowed(typeId, await TypeLogic.caches(), roleKey), true);
    }

    /** Coarse "can this role reach `requested` for this type AT ALL" — used by the
     *  reflection-blob filter to decide type/query visibility. A conditionally-readable type is visible. */
    export async function isAllowedForType(
        typeId: PrimaryKey,
        requested: TypeAllowedBasic,
        userInterface: boolean,
        roleKey?: string,
    ): Promise<boolean> {
        const wc = (await rulesLazy.value()).getEffectiveAllowed(typeId, await TypeLogic.caches(), roleKey);
        return maxBound(wc, userInterface) >= requested;
    }

    // The per-INSTANCE evaluation, LAST-MATCH-WINS:
    // Min/Max short-circuits, then iterate the condition rules IN REVERSE and return on the first whose
    // symbol set ALL holds for the entity (in-memory predicates), else the fallback. Used by the save gate
    // + the in-memory branch of the row filter. No current role (auth off) → allowed.
    export async function isAllowedFor(entity: Entity, requested: TypeAllowedBasic, userInterface: boolean, roleKey?: string): Promise<boolean> {
        if (requested === TypeAllowedBasic.Write && isEntityReadOnlyForCurrentUser(entity))
            return false;
        return isAllowedByRules(entity, requested, userInterface, roleKey);
    }

    async function isAllowedByRules(entity: Entity, requested: TypeAllowedBasic, userInterface: boolean, roleKey?: string): Promise<boolean> {
        const rk = roleKey ?? AuthLogic.currentRoleKey();
        if (rk == null || !AuthLogic.isEnabled())
            return true;
        const caches = await TypeLogic.caches();
        const tac = (await rulesLazy.value()).getEffectiveAllowed(caches.typeToId(entity.getType()), caches, rk);
        const min = minBound(tac, userInterface);
        if (requested <= min)
            return true;
        const max = maxBound(tac, userInterface);
        if (max < requested)
            return false;
        // Some of this role's condition rules may reference DB-only conditions (no in-memory predicate);
        // pre-evaluate them against this entity in SQL so the sync inTypeCondition below can read the result
        // (a no-op when every condition is registerCompile'd — the common case).
        // A QUERY-AUDITOR condition is filled here too, from its async per-instance predicate.
        await TypeConditionLogic.fillTypeConditions([entity]);
        for (let i = tac.conditionRules.length - 1; i >= 0; i--) {
            const cond = tac.conditionRules[i];
            if (cond.typeConditions.every(tc => TypeConditionLogic.inTypeCondition(entity, tc)))
                return typeAllowedGet(cond.allowed, userInterface) >= requested;
        }
        return typeAllowedGet(tac.fallback, userInterface) >= requested;
    }

    /**
     * May the current
     * role reach THIS ROW, asked of a lite rather than a loaded entity.
     *
     * Compile the role's rules into the same predicate the row filter is made of and ask the DATABASE
     * whether that one row passes. Built at expression level for the same reason `anySelectedReadonly` is
     * — the predicate only exists at runtime — and run in `ExecutionMode.global`, so the read is not
     * itself row-filtered.
     *
     * `args` is passed through to the TARGET type's own QUERY-AUDITOR conditions: "may I read this row"
     * can itself depend on how the row was asked for, and the row filter would evaluate those conditions
     * too.
     */
    export async function isAllowedForLite(
        lite: Lite<Entity>,
        requested: TypeAllowedBasic,
        userInterface: boolean,
        args?: FilterQueryArgs,
        roleKey?: string,
    ): Promise<boolean> {
        const rk = roleKey ?? AuthLogic.currentRoleKey();
        if (rk == null || !AuthLogic.isEnabled())
            return true;

        const ctor = lite.entityType as Type<Entity>;
        const caches = await TypeLogic.caches();
        const wc = (await rulesLazy.value()).getEffectiveAllowed(caches.typeToId(ctor), caches, rk);
        if (minBound(wc, userInterface) >= requested)
            return true;
        if (maxBound(wc, userInterface) < requested)
            return false;

        const audited = args != null && TypeConditionLogic.hasQueryAuditorConditions(ctor)
            ? await TypeConditionLogic.auditQueryConditions(ctor, args)
            : undefined;

        return await ExecutionMode.global(async () => {
            const qry = table(ctor).filter(q((e: Entity) => e.is(lite)));
            const filter = buildAuthFilter(ctor, qry.elementType, wc, requested, userInterface, audited);
            if (filter === "all")
                return true;
            if (filter === "none")
                return false;
            const some = new CallExpression(
                new PropertyExpression(qry.expression, "some"), [filter], LiteralType.boolean);
            return (await qry.translator.execute(some)) === true;
        });
    }

    const symbolLite = (s: TypeConditionSymbol): Lite<TypeConditionSymbol> => TypeConditionSymbol.newLite(s.id, s.key);

    // Runtime WithConditions → the mutable transport model.
    function toModel(wc: WithConditions<TypeAllowed>): WithConditionsModel {
        return WithConditionsModel.create({
            fallback: wc.fallback,
            conditionRules: wc.conditionRules.map(cr => ConditionRuleModel.create({
                typeConditions: cr.typeConditions.map(symbolLite),
                allowed: cr.allowed,
            })),
        });
    }

    // Edited model → runtime WithConditions, resolving each condition's symbol Lite
    // back to the shared symbol. Used to compare allowed vs allowedBase (redundant-rule detection).
    function fromModel(model: WithConditionsModel, symbolById: Map<string, TypeConditionSymbol>): WithConditions<TypeAllowed> {
        return new WithConditions<TypeAllowed>(model.fallback, model.conditionRules.map(cr =>
            new ConditionRule<TypeAllowed>(
                cr.typeConditions.map(lite => {
                    const s = symbolById.get(String(lite.id));
                    if (s == null) throw new Error(`TypeConditionSymbol id ${String(lite.id)} is not registered`);
                    return s;
                }),
                cr.allowed)));
    }

    // The admin pack: every type with the role's effective `allowed` and its
    // inherited `allowedBase` (each a full WithConditionsModel: fallback + condition rules), plus the
    // `availableConditions` the type registered (so the UI can offer them). The resource Lite carries the
    // clean name as its toStr for display.
    export async function getTypeRulePack(roleId: PrimaryKey): Promise<TypeRulePack> {
        const role = await table(RoleEntity).filter(q(r => r.id == roleId)).singleOrNull();
        if (role == null)
            throw new Error(`Role '${roleId}' not found`);
        const roleKey = role.toLite().key();
        // typeId -> the symbols registered for that type (only types with conditions appear).
        const caches = await TypeLogic.caches();
        const cache = await rulesLazy.value();
        const rules: TypeAllowedRule[] = [];
        for (const t of await table(TypeEntity).toArray()) {
            // Hide Parts (they inherit their owner — see PartOwnership) and enum side-tables. A SharedPart
            // is NOT an owned part, so it stays visible with its own manual rules.
            const ctor = caches.tryGetType(t.id);
            if ((ctor != null && parts.isPart(ctor)) || isEnumEntityType(ctor))
                continue;
            // The owner + its associated parts (altea-only; [owner, ...parts]). The min/max coloring folds
            // over the WHOLE closure, not just the main entity, so a row's summary reflects the parts a
            // drill-in would edit too (matching the modal that opens on click).
            const closure = ownedPartClosure(t.cleanName);
            const summary = async (fn: SummaryFn | undefined, slice?: readonly TypeConditionSymbol[]): Promise<DimensionSummaryModel> => {
                if (fn == null)
                    return DimensionSummaryModel.create({ min: toInt(-1), max: toInt(-1) });
                let min: number | undefined, max: number | undefined;
                for (const name of closure) {
                    const s = await fn(name, roleKey, slice);
                    if (s == null) continue;
                    min = min == null ? Number(s.min) : Math.min(min, Number(s.min));
                    max = max == null ? Number(s.max) : Math.max(max, Number(s.max));
                }
                return DimensionSummaryModel.create({ min: toInt(min ?? -1), max: toInt(max ?? -1) });
            };
            // Each condition row gets the summaries of ITS set, so its drill-in icons are coloured like the type
            // row's are for the fallback.
            const allowedWC = cache.getAllowed(t.id, caches, roleKey);
            const allowed = toModel(allowedWC);
            for (const [i, cr] of allowedWC.conditionRules.entries()) {
                allowed.conditionRules[i]!.propertiesSummary = await summary(summaryProviders.properties, cr.typeConditions);
                allowed.conditionRules[i]!.operationsSummary = await summary(summaryProviders.operations, cr.typeConditions);
            }
            rules.push(TypeAllowedRule.create({
                resource: TypeEntity.newLite(t.id, t.cleanName),
                allowed,
                allowedBase: toModel(cache.getAllowedBase(t.id, caches, roleKey)),
                // Per row, as Signum's TypeCache.ToAllowedRule: a conditioned type without a table (e.g.
                // SeparatorPartEntity under legacy mode) has no TypeEntity row and so never comes up.
                availableConditions: (ctor != null ? TypeConditionLogic.conditionsFor(ctor as Type<Entity>) : []).map(symbolLite),
                ownedParts: closure.slice(1), // [owner, ...parts] → just the parts
                propertiesSummary: await summary(summaryProviders.properties),
                operationsSummary: await summary(summaryProviders.operations),
                queriesSummary: await summary(summaryProviders.queries),
                packageName: (ctor != null ? getLocation(ctor.name)?.packageName : undefined) ?? "",
            }));
        }
        rules.sort((a, b) => a.resource.toString().localeCompare(b.resource.toString()));
        return TypeRulePack.create({ role: role.toLite(), strategy: MergeStrategy[role.mergeStrategy], rules });
    }

    // Persist the pack: a value equal to its inherited base is redundant
    // (delete the explicit rule); otherwise upsert a RuleType with the fallback + condition rows. Then
    // invalidate the cache. The condition rows (RuleTypeConditionEntity + its symbol junction) are owned,
    // so replacing the array orphan-deletes the old rows and inserts the new on save.
    export async function setTypeRulePack(pack: TypeRulePack): Promise<void> {
        const role = await table(RoleEntity).filter(q(r => r.id == pack.role.id)).singleOrNull();
        if (role == null)
            throw new Error(`Role '${pack.role.id}' not found`);
        const roleLite = role.toLite();
        const symbolById = new Map((await SymbolLogic.cache(TypeConditionSymbol)).symbols().map(s => [String(s.id), s]));
        const current = await table(RuleTypeEntity).filter(q(rt => rt.role == roleLite)).toArray();
        const currentByType = new Map(current.map(rt => [String(rt.resource.id), rt]));

        for (const r of pack.rules) {
            const existing = currentByType.get(String(r.resource.id));
            const isRedundant = fromModel(r.allowed, symbolById).equals(fromModel(r.allowedBase, symbolById));
            if (isRedundant) {
                if (existing != null)
                    await existing.delete();
                continue;
            }
            const rt = existing ?? RuleTypeEntity.create({
                role: roleLite,
                resource: TypeEntity.newLite(r.resource.id, r.resource.toString()),
            });
            rt.fallback = r.allowed.fallback;
            rt.conditionRules = r.allowed.conditionRules.map(cr => RuleTypeConditionEntity.create({
                allowed: cr.allowed,
                conditions: cr.typeConditions.map(lite => RuleTypeConditionEntity_Condition.create({ symbol: lite })),
            }));
            await rt.save();
        }
        invalidate();
    }

    // ---- AuthRules XML ------------------------------------------------------------------------
    async function exportXml(ctx: AuthExportCtx): Promise<{ name: string; content: unknown }> {
        const typeName = new Map((await table(TypeEntity).toArray()).map(t => [String(t.id), t.cleanName]));
        const condKey = new Map((await SymbolLogic.cache(TypeConditionSymbol)).symbols().map(s => [String(s.id), s.key]));
        const caches = await TypeLogic.caches();
        const rules = await rulesLazy.value();
        const stored = await table(RuleTypeEntity).toArray();
        const byRole = groupByRole(stored.filter(r =>
            !rules.getAllowed(r.resource.id!, caches, r.role.key()).equals(rules.getAllowedBase(r.resource.id!, caches, r.role.key()))));
        return {
            name: "Types",
            content: section("Type", ctx.orderedRoleKeys, ctx.roleName, byRole, r => {
                const conds = conditionsXml(r.conditionRules, v => TypeAllowed[v], id => condKey.get(String(id)) ?? String(id));
                return {
                    ...attrs({ Resource: typeName.get(String(r.resource.id)) ?? String(r.resource.id), Allowed: TypeAllowed[r.fallback] }),
                    ...(conds.length ? { Condition: conds } : {}),
                };
            }),
        };
    }

    function failNotDefined(tc: TypeConditionSymbol, ctor: Type<Entity>): never {
        throw new Error(`Type condition ${tc.key} is not defined for ${ctor.name}. Import AuthRules interactively.`);
    }

    async function importXml(auth: Record<string, unknown>, ctx: AuthImportCtx): Promise<SqlPreCommand | undefined> {
        const rows = sectionRows(auth, "Types", "Type");
        await ctx.replacements.askForReplacements(
            new Set(rows.map(x => x.Resource)),
            new Set([...ctx.nameToType].filter(([, ctor]) => !isEnumEntityType(ctor)).map(([name]) => name)),
            typeReplacementKey);
        await ctx.replacements.askForReplacements(
            new Set(rows.flatMap(x => (x.Condition ?? []).flatMap(c => c.Name.split(",").map(n => n.trim()).filter(Boolean)))),
            new Set(ctx.typeConditions.keys()),
            typeConditionReplacementKey);

        const caches = await TypeLogic.caches();
        const rules = conditionedRules<RuleTypeEntity>(TypeAllowed);
        return syncRulesScript(auth, ctx, {
            rootName: "Types",
            elementName: "Type",
            resourceName: TypeEntity.niceName(),
            stored: (await table(RuleTypeEntity).toArray()).filter(r => !isLegacyPartRule(r.resource.id, caches)),
            storedKey: r => caches.idToEntity(r.resource.id)?.cleanName ?? String(r.resource.id),
            toResource: s => {
                const name = ctx.replacements.apply(typeReplacementKey, s);
                if (!ctx.nameToType.has(name)) {
                    ctx.noteSkipped("Type", s);
                    return undefined;
                }
                if (isOwnedPart(ctx.nameToType.get(name) as Function | undefined)) {
                    ctx.noteSkipped("Type", s, "a @part in altea: its owner's rules govern it");
                    return undefined;
                }
                return name;
            },
            create: async (role, key, x) => {
                const ctor = ctx.nameToType.get(key)!;
                const conditionRules: RuleTypeConditionEntity[] = [];
                for (const xc of x.Condition ?? []) {
                    const tcs: TypeConditionSymbol[] = [];
                    for (const tc of conditionSymbols(xc, ctx))
                        if (TypeConditionLogic.isDefined(ctor, tc) || (ctx.replacements.interactive
                            ? !await SafeConsole.ask(`Type condition ${tc.key} is not defined for ${ctor.name}. Remove it?`)
                            : failNotDefined(tc, ctor)))
                            tcs.push(tc);
                    if (tcs.length > 0)
                        conditionRules.push(RuleTypeConditionEntity.create({
                            allowed: parseEnum(TypeAllowed, xc.Allowed),
                            conditions: tcs.map(tc => RuleTypeConditionEntity_Condition.create({ symbol: tc.toLite() })),
                        }));
                }
                return RuleTypeEntity.create({ role, resource: ctx.typeToEntity(ctor).toLite(), fallback: parseEnum(TypeAllowed, x.Allowed), conditionRules });
            },
            allowedComment: rules.allowedComment,
            update: rules.update,
        });
    }
}
