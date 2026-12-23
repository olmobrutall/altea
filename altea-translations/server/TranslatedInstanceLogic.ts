import "@altea/altea/server"; // installs save()/toLite()
import "@altea/altea/server/dynamicQuery/fluentIncludeQuery"; // FluentInclude.withQuery
import type { SchemaBuilder } from "@altea/altea/server/schema";
import type { ResetLazy } from "@altea/altea/server/resetLazy";
import { table } from "@altea/altea/server/table";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import { CultureInfoLogic } from "@altea/altea/server/cultureInfoLogic";
import { PropertyRouteTranslationLogic, type InstanceTranslationLookup } from "@altea/altea/server/propertyRouteTranslation";
import { TypeLogic, type TypeCaches } from "@altea/altea/server/typeLogic";
import { TypeEntity } from "@altea/altea/data/typeEntity";
import { Entity, type Type, type PrimaryKey } from "@altea/altea/data/entity";
import type { Quoted } from "quote-transformer/quoted";
import { setTranslatedFieldExpressionProvider } from "@altea/altea/server/dynamicQuery/tokenExpressions";
import { Lite } from "@altea/altea/data/lite";
import { PropertyRoute, PropertyRouteType, isOwnedPart, translationInstance } from "@altea/altea/data/propertyRoute";
import { PropertyRouteLogic } from "@altea/altea/server/propertyRouteLogic";
import { PropertyRouteEntity } from "@altea/altea/data/propertyRouteEntity";
import { Connector } from "@altea/altea/server/connection/connector";
import { SqlPreCommandSimple } from "@altea/altea/server/sync/sqlPreCommand";
import { CultureInfo } from "@altea/altea/data/utils/cultureInfo";
import { cleanTypeName, isLegacyMode } from "@altea/altea/data/registration";
import { PlainExcelGenerator } from "@altea/altea-office-template/server/excel/PlainExcelGenerator";
import {
    TranslatedInstanceEntity, TranslatedSummaryState, MatchTranslatedInstances,
} from "../data/Translation";
import type { ITranslator } from "./Translators";
import type { AutomaticTranslation, TranslatedTypeSummary } from "../data/TranslationDtos";

// Port of Signum.Translation's Instances/TranslatedInstanceLogic.cs (+ TranslatedInstanceSynchronizer.cs) —
// the storage, cache, status, sync and excel round-trip of PER-INSTANCE translations.
//
// The one structural divergence is that **there is no rowId**: altea has no MList, so a collection row is an
// ENTITY with its own lite. A translation is keyed by (culture, instance lite, route) — the row's lite plus
// the OWNER's route (`steps/title`) — and Signum's MList primary-key parsing and the `"route;rowId"`
// composite key collapse.
//
// LEGACY MODE keeps Signum's `LocalizedInstanceKey`: (culture, owner lite, route, rowId = the row's id), so
// a Signum database's translations read as they are; `RemoveTranslationsForMissingRowIds` is
// `cleanTranslations`, which compares the full key. PropertyRoute's `translationInstance` decides between
// the two, and it is the only reason a `rowId` appears below: outside legacy mode it is always null and
// the column does not exist.
//
// Other divergences:
//  - the lazy is ASYNC (altea's ResetLazy), so every reader awaits; `translatedFieldFunc` — which is SYNC,
//    because it is called from the serializer — reads a snapshot the lazy refreshes (the pattern
//    CultureInfoLogic and GlobalsLogic already use).
//  - `Schema.GetInMemoryFilter<TranslatedInstanceEntity>` (the row-level visibility filter applied to the
//    excel export) has no counterpart: altea enforces type conditions as a QUERY filter, so the rows the
//    export reads are already scoped.
//  - `BulkInsert` becomes a plain save loop inside the transaction — the volumes here are one type's
//    translations, and a bulk insert would bypass the entity events.
export namespace TranslatedInstanceLogic {

    /** Signum's `LocalizedInstanceKey` minus the rowId: "<lite key>|<route>". */
    export type InstanceKey = string;

    /**
     * `rowId` is the collection row a route through a collection names (Signum's `RowId`); absent otherwise.
     * Lower-cased: Signum stored a Guid row id in lower case, while SQL Server hands a uniqueidentifier back
     * in upper case, and Signum compared them as Guids.
     */
    export function instanceKey(lite: Lite<Entity>, route: string, rowId?: string | null): InstanceKey {
        return rowId == null ? `${lite.key()}|${route}` : `${lite.key()}|${route}|${rowId.toLowerCase()}`;
    }

    /** Signum's `DefaultCulture` — the language the stored (untranslated) values are written in. */
    let getDefaultCulture: () => string = () => CultureInfo.defaultUICulture();
    export function defaultCulture(): string { return getDefaultCulture(); }

    /**
     * Signum's `InstanceFilters` — an optional per-type predicate narrowing which rows are worth
     * translating at all ("only the user queries that a dashboard or a toolbar actually shows"). The Status
     * and Sync pages offer it as the "only recommended instances" toggle.
     */
    const instanceFilters = new Map<Type<Entity>, (e: Entity) => boolean>();

    export function registerFilter<T extends Entity>(type: Type<T>, filter: (e: T) => boolean): void {
        instanceFilters.set(type, filter as (e: Entity) => boolean);
    }

    // culture → key → row. Async lazy + a SYNC snapshot, because the serializer hook cannot await.
    let localizationCache: ResetLazy<Map<string, Map<InstanceKey, TranslatedInstanceEntity>>> = null!;
    let snapshot = new Map<string, Map<InstanceKey, TranslatedInstanceEntity>>();

    export function start(sb: SchemaBuilder, defaultCultureFn: () => string): void {
        if (sb.alreadyDefined(start))
            return;

        getDefaultCulture = defaultCultureFn;

        PropertyRouteTranslationLogic.start(sb);

        // A translation POINTS at a route row, so this module brings the routes table along (idempotent).
        PropertyRouteLogic.start(sb);

        const included = sb.include(TranslatedInstanceEntity).withQuery();
        // Signum's unique index. `rowId` is a column in legacy mode only (see the entity).
        if (sb.settings.legacyMode)
            included.withUniqueIndex(q(e => [e.culture, e.propertyRoute, e.instance, e.rowId]));
        else
            included.withUniqueIndex(q(e => [e.culture, e.propertyRoute, e.instance]));

        // Signum's `EntityEvents<PropertyRouteEntity>().PreDeleteSqlSync`: a route the sync is removing takes
        // its translations with it, or its DELETE fails on `property_route_id`.
        sb.schema.entityEvents(PropertyRouteEntity).preDeleteSqlSync.push(property => {
            const t = sb.schema.tryTable(TranslatedInstanceEntity);
            const column = t?.fields["propertyRoute"]?.field.columns()[0];
            if (t == null || column == null)
                return undefined;
            const builder = Connector.current().sqlBuilder;
            return new SqlPreCommandSimple(
                `DELETE FROM ${builder.objectName(t.name)} WHERE ${builder.sqlEscape(column.name)} = ${property.id};`);
        });

        localizationCache = sb.globalLazy(async () => {
            const all = await table(TranslatedInstanceEntity).toArray();
            const byCulture = new Map<string, Map<InstanceKey, TranslatedInstanceEntity>>();
            for (const ti of all) {
                const culture = ti.culture.name;
                const map = byCulture.get(culture) ?? byCulture.set(culture, new Map()).get(culture)!;
                map.set(instanceKey(ti.instance, ti.propertyRoute.path, ti.rowId), ti);
            }
            snapshot = byCulture;
            return byCulture;
        }, { invalidateWith: [TranslatedInstanceEntity] });

        // Signum's `PropertyRouteTranslationLogic.TranslatedFieldFunc`: the resolver every read goes
        // through. A translation whose ORIGINAL no longer matches the row's current value is stale and is
        // NOT used — the fallback wins, and the Sync page lists it.
        PropertyRouteTranslationLogic.translatedFieldFunc = (lite, route, fallback, rowId) => {
            const ti = getTranslatedInstance(lite, route.propertyString(), CultureInfo.currentUICulture(), rowId);
            if (ti != undefined && (fallback == null || normalize(ti.originalText) === normalize(fallback)))
                return ti.translatedText;
            return fallback;
        };

        // The user-asset XML carries an asset's translations; it reads and writes them through these.
        PropertyRouteTranslationLogic.loadInstanceTranslations = loadInstanceTranslations;
        PropertyRouteTranslationLogic.saveInstanceTranslations = saveInstanceTranslations;
        sb.schema.entityEvents(TranslatedInstanceEntity).saved.push(ti => raiseChanged([ti.instance]));
        sb.schema.entityEvents(TranslatedInstanceEntity).preUnsafeDelete.push(async query =>
            raiseChanged(await query.map(q(ti => ti.instance)).toArray()));

        PropertyRouteTranslationLogic.installSerializerHook();

        // Signum's `PropertyRouteTranslationLogic.TranslatedFieldExpression`, behind the `Translated` query
        // token. Unlike the resolver above it does not check the original text, as in Signum.
        setTranslatedFieldExpressionProvider(route => {
            if (!PropertyRouteTranslationLogic.isTranslateable(route) || route.getMListItemsRoute() != undefined)
                return undefined;
            const pr = PropertyRouteLogic.tryGetPropertyRouteEntitySync(route.rootType.toTypeEntity(), route.propertyString());
            if (pr == undefined)
                return undefined;
            return translatedTextExpression(pr.id!, CultureInfo.currentUICulture());
        });

        PropertyRouteTranslationLogic.isActivated = true;
    }

    // From the TABLE, not the cache: the caller may have just saved some in its own transaction — unless it
    // says it is read-only (`cached`), when the localization cache answers the same with no query.
    async function loadInstanceTranslations(options?: { cached?: boolean }): Promise<InstanceTranslationLookup> {
        const byKey = new Map<InstanceKey, TranslatedInstanceEntity[]>();
        const rows = options?.cached
            ? [...(await localizationCache.value()).values()].flatMap(byInstance => [...byInstance.values()])
            : await table(TranslatedInstanceEntity).toArray() as TranslatedInstanceEntity[];
        for (const ti of rows) {
            const key = instanceKey(ti.instance, ti.propertyRoute.path, ti.rowId);
            (byKey.get(key) ?? byKey.set(key, []).get(key)!).push(ti);
        }
        return {
            get: (lite, route, rowId, currentValue) => new Map((byKey.get(instanceKey(lite, route, rowId)) ?? [])
                .filter(ti => currentValue != null && normalize(ti.originalText) === normalize(currentValue))
                .map(ti => [ti.culture.name, ti.translatedText])),
        };
    }

    async function saveInstanceTranslations(lite: Lite<Entity>, rootType: Type<Entity>, route: string, rowId: string | null, originalText: string | null,
        texts: ReadonlyMap<string, string>): Promise<void> {
        await Transaction.create(async () => {
            const key = instanceKey(lite, route, rowId);
            const existing = (await table(TranslatedInstanceEntity).filter(q(ti => ti.instance.is(lite))).toArray())
                .filter(ti => instanceKey(ti.instance, ti.propertyRoute.path, ti.rowId) === key);

            for (const ti of existing) {
                const text = originalText == null ? undefined : texts.get(ti.culture.name);
                if (text == undefined || text === "")
                    await ti.delete();
                else if (ti.translatedText !== text || ti.originalText !== originalText) {
                    ti.translatedText = text;
                    ti.originalText = originalText!;
                    await ti.save();
                }
            }

            if (originalText == null)
                return;
            const missing = [...texts].filter(([culture, text]) => text !== "" && !existing.some(ti => ti.culture.name === culture));
            if (missing.length == 0)
                return;
            const propertyRoute = await PropertyRouteLogic.toPropertyRouteEntity(typeEntityOf(rootType, await TypeLogic.caches()), route);
            for (const [culture, text] of missing)
                await TranslatedInstanceEntity.create({
                    culture: await CultureInfoLogic.getCulture(culture),
                    instance: lite,
                    propertyRoute,
                    rowId,
                    originalText,
                    translatedText: text,
                }).save();
        });
    }

    async function raiseChanged(instances: Lite<Entity>[]): Promise<void> {
        for (const handler of PropertyRouteTranslationLogic.instanceTranslationsChanged)
            await handler(instances);
    }

    /** Warm the sync snapshot after `schema.initialize()` (the pattern CultureInfoLogic uses). */
    export async function warmUp(): Promise<void> {
        await localizationCache.value();
    }

    // Signum compares originals ignoring line endings, so a CRLF/LF difference is not a stale translation.
    function normalize(text: string): string {
        return text.replace(/\r/g, "").replace(/\n/g, "");
    }

    /** The stored translation of the route row `routeId`, in `culture` or else its neutral one, or null. */
    export function translatedTextExpression(routeId: PrimaryKey, culture: string): Quoted<(instance: Entity) => string | null> {
        const dash = culture.indexOf("-");
        const neutralCulture = dash > 0 ? culture.slice(0, dash) : culture;
        // `rowId` is a column in legacy mode only, where a row of the same owner and route has one.
        if (isLegacyMode())
            return q(instance => table(TranslatedInstanceEntity)
                .filter(q(ti => ti.instance.is(instance) && ti.propertyRoute.id == routeId && ti.rowId == null
                    && (ti.culture.name == culture || ti.culture.name == neutralCulture)))
                .orderByDescending(q(ti => ti.culture.name.length))
                .firstOrNull().$v?.translatedText ?? null);
        return q(instance => table(TranslatedInstanceEntity)
            .filter(q(ti => ti.instance.is(instance) && ti.propertyRoute.id == routeId
                && (ti.culture.name == culture || ti.culture.name == neutralCulture)))
            .orderByDescending(q(ti => ti.culture.name.length))
            .firstOrNull().$v?.translatedText ?? null);
    }

    /**
     * Signum's `GetTranslatedInstance` — with the same culture fallback: the exact culture, then its
     * neutral language ("es-AR" → "es").
     */
    export function getTranslatedInstance(lite: Lite<Entity>, route: string, culture: string, rowId?: string | null): TranslatedInstanceEntity | undefined {
        const key = instanceKey(lite, route, rowId);
        const exact = snapshot.get(culture)?.get(key);
        if (exact != undefined)
            return exact;
        const dash = culture.indexOf("-");
        return dash > 0 ? snapshot.get(culture.slice(0, dash))?.get(key) : undefined;
    }

    // ---- Status ------------------------------------------------------------------------------------

    /** Signum's `TranslationInstancesStatus` — the grid on the instance status page. */
    export async function translationInstancesStatus(applyFilter = true): Promise<TranslatedTypeSummary[]> {
        const cultures = await currentCultures();
        const result: TranslatedTypeSummary[] = [];

        for (const type of PropertyRouteTranslationLogic.translatableTypes()) {
            for (const culture of cultures) {
                const isDefault = culture === defaultCulture();
                result.push({
                    type: cleanTypeName(type),
                    culture,
                    isDefaultCulture: isDefault,
                    // Signum only computes a state for a NEUTRAL, non-default culture; the rest are "-".
                    state: !isDefault && !culture.includes("-") ? await getState(type, culture, applyFilter) : null,
                });
            }
        }
        return result;
    }

    /** Signum's `TranslationLogic.CurrentCultureInfos` — the app's cultures, the default first. */
    export async function currentCultures(): Promise<string[]> {
        const def = defaultCulture();
        return (await CultureInfoLogic.applicationCultures())
            .sort((a, b) => (a === def ? -1 : b === def ? 1 : a.localeCompare(b)));
    }

    async function getState(type: Type<Entity>, culture: string, applyFilter: boolean): Promise<TranslatedSummaryState> {
        const master = await fromEntities(type, applyFilter);
        const translations = await translationsForType(type, culture);

        const anyMissing = [...master.entries()].some(([key, value]) => {
            if (value == null || value === "")
                return false;
            const ti = translations.get(key);
            return ti == undefined || normalize(ti.originalText) !== normalize(value);
        });

        if (!anyMissing)
            return TranslatedSummaryState.Completed;

        return translations.size === 0 ? TranslatedSummaryState.None : TranslatedSummaryState.Pending;
    }

    // ---- Reading the current values -----------------------------------------------------------------

    export interface MasterValue {
        /** The instance the text is stored under: for a field of a collection row, the row (in legacy mode
         *  its owner) — see `translationInstance`. */
        lite: Lite<Entity>;
        /** A route of the type asked for, whichever the instance. */
        route: string;
        /** LEGACY MODE: the collection row's id, for a route through a collection. Null otherwise. */
        rowId: string | null;
        text: string | null;
    }

    /**
     * How a page, an excel file and a posted record address one cell of an instance: the plain route, or in
     * LEGACY MODE Signum's composite `"route;rowId"` for a route through a collection.
     */
    export function routeKey(route: string, rowId: string | null | undefined): string {
        return rowId == null ? route : `${route};${rowId}`;
    }

    export function splitRouteKey(key: string): { route: string; rowId: string | null } {
        const i = key.indexOf(";");
        return i < 0 ? { route: key, rowId: null } : { route: key.slice(0, i), rowId: key.slice(i + 1) };
    }

    /**
     * Signum's `FromEntities` — the CURRENT value of every translatable route of every row of `type`,
     * keyed the same way the cache is. This is the "what should be translated" side of every comparison.
     *
     * Signum builds one query per route (a per-route lambda + an MList query); altea reads the ROWS once
     * and walks their routes in memory, since the `@part` rows load with their owner.
     */
    export async function fromEntities(type: Type<Entity>, applyFilter = false): Promise<Map<InstanceKey, string | null>> {
        const result = new Map<InstanceKey, string | null>();
        for (const v of await masterValues(type, applyFilter))
            result.set(instanceKey(v.lite, v.route, v.rowId), v.text);
        return result;
    }

    export async function masterValues(type: Type<Entity>, applyFilter = false): Promise<MasterValue[]> {
        const routes = [...PropertyRouteTranslationLogic.routesOf(type).keys()]
            .map(path => ({ path, steps: routeSteps(PropertyRoute.parse(type, path)) }));
        if (routes.length === 0)
            return [];

        const filter = applyFilter ? instanceFilters.get(type) : undefined;
        const rows = await ExecutionMode.global(() => table(type as Type<Entity>).toArray());

        const result: MasterValue[] = [];
        for (const row of rows) {
            if (filter != undefined && !filter(row))
                continue;
            for (const { path, steps } of routes)
                for (const { part, value } of walkRoute(row, steps)) {
                    const { instance, rowId } = translationInstance(row, part ?? undefined);
                    result.push({ lite: instance.toLite(), route: path, rowId, text: typeof value === "string" ? value : null });
                }
        }
        return result;
    }

    function routeSteps(route: PropertyRoute): PropertyRoute[] {
        const steps: PropertyRoute[] = [];
        for (let r: PropertyRoute | undefined = route; r != undefined && r.propertyRouteType !== PropertyRouteType.Root; r = r.parent)
            steps.unshift(r);
        return steps;
    }

    interface RouteValue { part: Entity | null; value: unknown }

    // One value per collection row reached, with the innermost `@part` on the way (a collection row, a
    // part's content) — the instance the serializer shows the translation on, or in legacy mode its RowId.
    function walkRoute(root: Entity, steps: PropertyRoute[]): RouteValue[] {
        let current: RouteValue[] = [{ part: null, value: root }];
        for (const step of steps) {
            const next: RouteValue[] = [];
            for (const c of current) {
                if (c.value == null)
                    continue;
                switch (step.propertyRouteType) {
                    case PropertyRouteType.FieldOrProperty:
                        next.push({ part: c.part, value: (c.value as Record<string, unknown>)[step.fieldInfo!.name] });
                        break;
                    case PropertyRouteType.MListItems:
                        for (const item of c.value as unknown[])
                            next.push({ part: c.part, value: item });
                        break;
                    case PropertyRouteType.Cast:
                        if (c.value instanceof (step.type.getFunction() as Type<Entity>))
                            next.push(c);
                        break;
                    case PropertyRouteType.Mixin:
                        next.push(c); // a mixin's fields are inlined on its owner
                        break;
                    default:
                        throw new Error(`Unexpected '${step.propertyRouteType}' step in translatable route '${step.toString()}'`);
                }
            }
            current = next.map(c => c.value instanceof Entity && c.value !== root && isOwnedPart(c.value.constructor)
                ? { part: c.value, value: c.value } : c);
        }
        return current;
    }

    /** Signum's `TranslationsForType` — the stored translations of one type, for one culture (or all). */
    export async function translationsForType(type: Type<Entity>, culture: string): Promise<Map<InstanceKey, TranslatedInstanceEntity>> {
        const all = await localizationCache.value();
        const forCulture = all.get(culture);
        if (forCulture == undefined)
            return new Map();

        const typeLite = typeEntityOf(type, await TypeLogic.caches());
        const result = new Map<InstanceKey, TranslatedInstanceEntity>();
        for (const [key, ti] of forCulture)
            if (String(ti.propertyRoute.rootType.id) === String(typeLite.id))
                result.set(key, ti);
        return result;
    }

    /** Every culture's translations of one type (Signum's `TranslationsForType(type, null)`). */
    export async function allTranslationsForType(type: Type<Entity>): Promise<Map<string, Map<InstanceKey, TranslatedInstanceEntity>>> {
        const result = new Map<string, Map<InstanceKey, TranslatedInstanceEntity>>();
        for (const culture of await currentCultures())
            result.set(culture, await translationsForType(type, culture));
        return result;
    }

    // ---- The sync diff -------------------------------------------------------------------------------

    export interface RouteConflict {
        oldOriginal?: string;
        oldTranslation?: string;
        original: string;
        automaticTranslations: AutomaticTranslation[];
    }

    export interface InstanceChanges {
        instance: Lite<Entity>;
        /** {@link routeKey} → culture → what that culture has for it. */
        routeConflicts: Map<string, Map<string, RouteConflict>>;
    }

    /**
     * Signum's `GetInstanceChanges` — per instance, the routes whose CURRENT text has no matching
     * translation in `targetCulture`, with what every other culture has for them as source material.
     */
    export async function getInstanceChanges(
        type: Type<Entity>, targetCulture: string, cultures: string[], applyFilter = true,
    ): Promise<InstanceChanges[]> {

        const support = await allTranslationsForType(type);
        const target = support.get(targetCulture);
        const master = await masterValues(type, applyFilter);
        const def = defaultCulture();

        const byInstance = new Map<string, { lite: Lite<Entity>; values: MasterValue[] }>();
        for (const v of master) {
            const k = v.lite.key();
            (byInstance.get(k) ?? byInstance.set(k, { lite: v.lite, values: [] }).get(k)!).values.push(v);
        }

        const result: InstanceChanges[] = [];
        for (const { lite, values } of byInstance.values()) {
            const routeConflicts = new Map<string, Map<string, RouteConflict>>();

            for (const v of values) {
                if (v.text == null || v.text === "")
                    continue;
                const key = instanceKey(lite, v.route, v.rowId);
                const t = target?.get(key);
                if (t != undefined && normalize(t.originalText) === normalize(v.text))
                    continue; // already translated FROM this exact text

                const byCulture = new Map<string, RouteConflict>();
                for (const c of cultures) {
                    // The DEFAULT culture's "original" is the row's own value; another culture's is its
                    // stored translation, but only when it was made from the same original.
                    const str = c === def ? v.text
                        : (() => {
                            const s = support.get(c)?.get(key);
                            return s != undefined && normalize(s.originalText) === normalize(v.text!) ? s.translatedText : undefined;
                        })();
                    if (str == undefined || str === "")
                        continue;
                    byCulture.set(c, {
                        original: str,
                        // A STALE translation in the target culture is worth showing: the old original and
                        // the old text are what the sync page diffs.
                        oldOriginal: c === def ? t?.originalText : undefined,
                        oldTranslation: c === def ? t?.translatedText : undefined,
                        automaticTranslations: [],
                    });
                }
                if (byCulture.size > 0)
                    routeConflicts.set(routeKey(v.route, v.rowId), byCulture);
            }

            if (routeConflicts.size > 0)
                result.push({ instance: lite, routeConflicts });
        }

        // Signum orders the instances that have a STALE translation first — those are the ones a reviewer
        // most wants to see.
        return result.sort((a, b) => Number(hasOld(b)) - Number(hasOld(a)));
    }

    function hasOld(ic: InstanceChanges): boolean {
        for (const byCulture of ic.routeConflicts.values())
            for (const rc of byCulture.values())
                if (rc.oldOriginal != undefined)
                    return true;
        return false;
    }

    /** Signum's `MaxTotalSyncCharacters` for the instance half. */
    export let maxTotalSyncCharacters = 4000;

    /**
     * Signum's `TranslatedInstanceSynchronizer.GetTypeInstanceChangesTranslated` — the sync diff, chunked
     * and with the automatic suggestions filled in.
     */
    export async function getTypeInstanceChangesTranslated(
        translators: ITranslator[], type: Type<Entity>, targetCulture: string, applyFilter = true,
    ): Promise<{ instances: InstanceChanges[]; totalInstances: number }> {

        const cultures = (await currentCultures()).filter(c => c !== targetCulture);
        let instances = await getInstanceChanges(type, targetCulture, cultures, applyFilter);
        const totalInstances = instances.length;

        let used = 0;
        const chunk: InstanceChanges[] = [];
        for (const ic of instances) {
            const length = totalOriginalLength(ic);
            if (chunk.length > 0 && used + length > maxTotalSyncCharacters)
                break;
            chunk.push(ic);
            used += length;
        }
        instances = chunk;

        // Signum's TranslateInstances: one batch per SOURCE culture, through every translator.
        const groups = new Map<string, RouteConflict[]>();
        for (const ic of instances)
            for (const byCulture of ic.routeConflicts.values())
                for (const [culture, rc] of byCulture)
                    (groups.get(culture) ?? groups.set(culture, []).get(culture)!).push(rc);

        for (const [culture, group] of groups) {
            const originals = group.map(a => a.original);
            for (const tr of translators) {
                const translations = await tr.translateBatch(originals, culture, targetCulture);
                if (translations == null)
                    continue;
                group.forEach((rc, i) => {
                    const text = translations[i];
                    if (text != null)
                        rc.automaticTranslations.push({ text, translatorName: tr.name });
                });
            }
        }

        return { instances, totalInstances };
    }

    function totalOriginalLength(ic: InstanceChanges): number {
        const def = defaultCulture();
        let total = 0;
        for (const byCulture of ic.routeConflicts.values())
            total += byCulture.get(def)?.original.length ?? 0;
        return total;
    }

    // ---- Saving ---------------------------------------------------------------------------------------

    export interface TranslationRecord {
        culture: string;
        instance: Lite<Entity>;
        /** A {@link routeKey}: the route (in legacy mode with its row, for one through a collection). */
        route: string;
        originalText: string;
        translatedText: string;
    }

    /**
     * Signum's `SaveRecordsByInstance` — reconcile what the page posted against what the database has for
     * this type: insert the new, update the changed, delete the ones whose translation was cleared.
     *
     * `isSync` is Signum's flag for "these came from the sync page": a record with no translated text is
     * simply nothing to save (the user skipped it), where on the VIEW page it means "clear it".
     */
    export async function saveRecordsByInstance(
        records: TranslationRecord[], type: Type<Entity>, isSync: boolean, culture: string | undefined,
    ): Promise<void> {

        const should = new Map<string, TranslationRecord>();
        for (const r of records) {
            if (isSync && (r.translatedText ?? "") === "")
                continue;
            const { route, rowId } = splitRouteKey(r.route);
            should.set(`${r.culture}|${instanceKey(r.instance, route, rowId)}`, r);
        }

        const current = new Map<string, TranslatedInstanceEntity>();
        for (const [c, byKey] of await allTranslationsForType(type)) {
            if (culture != undefined && c !== culture)
                continue;
            for (const [key, ti] of byKey)
                current.set(`${c}|${key}`, ti);
        }

        await Transaction.create(async () => {
            const typeLite = typeEntityOf(type, await TypeLogic.caches());

            // Signum's: every distinct route resolved ONCE and the new ones saved up front, so all the
            // records of one route — every part row of a collection, every culture — point at one row.
            const routes = new Map<string, PropertyRouteEntity>();
            for (const n of should.values()) {
                const { route } = splitRouteKey(n.route);
                if (!routes.has(route))
                    routes.set(route, await PropertyRouteLogic.toPropertyRouteEntity(typeLite, route));
            }
            for (const pr of routes.values())
                if (pr.isNew)
                    await pr.save();

            for (const [key, n] of should) {
                const existing = current.get(key);
                if (existing == undefined) {
                    if ((n.translatedText ?? "") === "")
                        continue;
                    const { route, rowId } = splitRouteKey(n.route);
                    await TranslatedInstanceEntity.create({
                        culture: (await CultureInfoLogic.getCulture(n.culture)),
                        instance: n.instance,
                        propertyRoute: routes.get(route)!,
                        rowId,
                        originalText: n.originalText,
                        translatedText: n.translatedText,
                    }).save();
                } else if ((n.translatedText ?? "") === "") {
                    await existing.delete();
                } else if (existing.translatedText !== n.translatedText || existing.originalText !== n.originalText) {
                    existing.originalText = n.originalText;
                    existing.translatedText = n.translatedText;
                    await existing.save();
                }
            }
        });

        localizationCache.reset();
        await warmUp();
    }

    /**
     * Signum's `SaveRecordsByOriginalText` — the "different database" import mode: match by (route,
     * original text) instead of by instance id, so a file exported from another environment still lands.
     */
    export async function saveRecordsByOriginalText(
        records: TranslationRecord[], type: Type<Entity>, isSync: boolean, culture: string | undefined,
    ): Promise<void> {

        // (route, originalText) → culture → translated
        const byText = new Map<string, Map<string, string>>();
        const conflicts = new Map<string, Set<string>>();
        for (const r of records) {
            if (isSync && (r.translatedText ?? "") === "")
                continue;
            const k = `${splitRouteKey(r.route).route}|${r.originalText}`;
            const byCulture = byText.get(k) ?? byText.set(k, new Map()).get(k)!;
            const existing = byCulture.get(r.culture);
            if (existing != undefined && existing !== r.translatedText)
                (conflicts.get(r.originalText) ?? conflicts.set(r.originalText, new Set([existing])).get(r.originalText)!).add(r.translatedText);
            byCulture.set(r.culture, r.translatedText);
        }

        if (conflicts.size > 0)
            throw new Error("There are more than one translations for:\n"
                + [...conflicts].map(([text, set]) => ` * ${text}: ${[...set].join(", ")}`).join("\n"));

        // The rows that currently HAVE each (route, originalText).
        const expanded: TranslationRecord[] = [];
        for (const v of await masterValues(type)) {
            if (v.text == null || v.text === "")
                continue;
            const byCulture = byText.get(`${v.route}|${v.text}`);
            if (byCulture == undefined)
                continue;
            for (const [c, translatedText] of byCulture)
                if (culture == undefined || culture === c)
                    expanded.push({ culture: c, instance: v.lite, route: routeKey(v.route, v.rowId), originalText: v.text, translatedText });
        }

        await saveRecordsByInstance(expanded, type, isSync, culture);
    }

    /**
     * Signum's `CleanTranslations` — drop translations whose route no longer exists, or whose row is gone.
     * Returns how many were deleted (the sync page reports it).
     */
    export async function cleanTranslations(type: Type<Entity>): Promise<number> {
        const validRoutes = [...PropertyRouteTranslationLogic.routesOf(type).keys()];
        const typeLite = typeEntityOf(type, await TypeLogic.caches());
        const liveKeys = new Set((await masterValues(type)).map(v => instanceKey(v.lite, v.route, v.rowId)));

        const stale = (await table(TranslatedInstanceEntity).filter(q(a => a.propertyRoute.rootType.is(typeLite))).toArray())
            .filter(ti => !validRoutes.includes(ti.propertyRoute.path)
                || !liveKeys.has(instanceKey(ti.instance, ti.propertyRoute.path, ti.rowId)));

        if (stale.length === 0)
            return 0;

        await Transaction.create(async () => {
            for (const ti of stale)
                await ti.delete();
        });

        localizationCache.reset();
        await warmUp();
        return stale.length;
    }

    // ---- Excel -----------------------------------------------------------------------------------------

    const EXCEL_HEADERS = ["Instance", "Path", "Original", "Translated"];

    export interface FileContent { fileName: string; bytes: Uint8Array }

    /** Signum's `ExportExcelFile` — the translations that EXIST, for review. */
    export async function exportExcelFile(type: Type<Entity>, culture: string, applyFilter = true): Promise<FileContent> {
        const master = await fromEntities(type, applyFilter);
        const translations = await translationsForType(type, culture);

        const rows = [...translations.entries()]
            .filter(([key]) => master.has(key))
            .map(([, ti]) => [ti.instance.key(), routeKey(ti.propertyRoute.path, ti.rowId), ti.originalText, ti.translatedText])
            .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));

        return {
            fileName: `${cleanTypeName(type)}.${culture}.View.xlsx`,
            bytes: PlainExcelGenerator.writeStringTable(`${cleanTypeName(type)} — ${culture}`, EXCEL_HEADERS, rows),
        };
    }

    /** Signum's `ExportExcelFileSync` — what is still MISSING, for a translator to fill in. */
    export async function exportExcelFileSync(type: Type<Entity>, culture: string, applyFilter = true): Promise<FileContent> {
        const def = defaultCulture();
        const changes = await getInstanceChanges(type, culture, [def], applyFilter);

        const rows = changes.flatMap(ic => [...ic.routeConflicts.entries()]
            .map(([route, byCulture]) => [ic.instance.key(), route, byCulture.get(def)?.original ?? "", ""]))
            .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));

        return {
            fileName: `${cleanTypeName(type)}.${culture}.Sync.xlsx`,
            bytes: PlainExcelGenerator.writeStringTable(`${cleanTypeName(type)} — ${culture}`, EXCEL_HEADERS, rows),
        };
    }

    /**
     * Signum's `ImportExcelFile` — read an edited sheet back. Type and culture come from the FILE NAME
     * (`Order.es.View.xlsx`), exactly as Signum does, so the file is self-describing.
     */
    export async function importExcelFile(bytes: Uint8Array, fileName: string, mode: MatchTranslatedInstances): Promise<{ type: string; culture: string }> {
        const parts = fileName.split(".");
        if (parts.length < 3)
            throw new Error(`'${fileName}' should be named '<Type>.<culture>.View.xlsx'`);
        const typeName = parts[0];
        const culture = parts[1];

        const type = Entity.resolveType(typeName);

        const records: TranslationRecord[] = PlainExcelGenerator.readStringTable(bytes, EXCEL_HEADERS.length)
            .filter(cells => (cells[0] ?? "") !== "")
            .map(cells => ({
                culture,
                instance: Lite.parse(cells[0]!),
                route: cells[1] ?? "",
                originalText: cells[2] ?? "",
                translatedText: cells[3] ?? "",
            }));

        if (mode === MatchTranslatedInstances.ByInstanceID)
            await saveRecordsByInstance(records, type, false, culture);
        else
            await saveRecordsByOriginalText(records, type, false, culture);

        return { type: typeName, culture };
    }
}

// The TypeEntity row for an entity ctor (Signum's `type.ToTypeEntity()`). TypeLogic exposes the id→row
// direction, so this is the one hop across.
function typeEntityOf(type: Type<Entity>, caches: TypeCaches): TypeEntity {
    const te = caches.tryTypeToEntity(type);
    if (te == undefined)
        throw new Error(`No TypeEntity row for '${type.name}'`);
    return te;
}
