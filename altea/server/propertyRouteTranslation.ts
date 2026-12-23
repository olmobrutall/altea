import { Entity, type Type } from "../data/entity";
import type { Lite } from "../data/lite";
import { PropertyRoute, PropertyRouteType } from "../data/propertyRoute";
import type { TranslatableRouteType } from "../data/reflection";
import { setTranslatedFieldProvider } from "../data/serializer";
import type { SchemaBuilder } from "./schema/schemaBuilder";
import { isEntityType } from "../data/registration";
import type { BaseEntity } from "../data/entity";

// Port of Signum's `PropertyRouteTranslationLogic` (Signum/Basics/PropertyRouteTranslationLogic.cs) —
// the registry of which property routes carry a PER-INSTANCE translation, and the resolver that turns a
// (instance, route) pair into the text for the current UI culture.
//
// It lives in the FRAMEWORK, exactly where Signum puts it, because the READ side is used everywhere: an
// entity view, a query, an e-mail template. What is NOT here is the storage — the TranslatedInstance
// table, the editor pages, the excel round-trip and the auto-translators are @altea/altea-translations,
// which installs itself into {@link translatedFieldFunc} and flips {@link isActivated}. With the module
// absent every call falls through to the fallback string, so a consumer needs no null checks.
//
// altea divergences from Signum's file:
//  - **a collection row is its own instance.** Signum keys a translation by (root instance, route THROUGH
//    an MList, rowId), because an MList row is not an entity. altea's rows are `@part` ENTITIES, so a
//    field on a row is keyed by (the ROW's lite, the OWNER's route — `steps/title`) and there is no rowId.
//    LEGACY MODE keeps Signum's key — (owner, route, rowId = the row's id) — so a Signum database's
//    translations read as they are. PropertyRoute's `translationInstance` is the one place that decides;
//    every `rowId` below is null outside legacy mode.
//  - **the QUERY form is the `Translated` query token**, whose SQL is the hook @altea/altea-translations
//    installs with `setTranslatedFieldExpressionProvider` (dynamicQuery/tokenExpressions.ts), not an
//    `As.ReplaceExpression` swap; it is offered for a route outside any collection only. Entities get the
//    `<field>_translated` JSON property the serializer ships (see setTranslatedFieldProvider).
//  - `TranslatedField<T>(entity, e => e.Name)` / `TranslatedMList` / `TranslatedElement` are one
//    function here — {@link translatedField} — since without MLists there is only one shape.
export namespace PropertyRouteTranslationLogic {

    /** Signum's `TranslateableRoutes`: root ctor → route `propertyString()` → how it is edited. */
    export const translateableRoutes = new Map<Type<BaseEntity>, Map<string, TranslatableRouteType>>();

    /** Signum's `IsActivated` — true once @altea/altea-translations has started. */
    export let isActivated = false;

    /**
     * Signum's `Start(sb)`: on schema completion, scan every included type's property routes for
     * `@translatable` and register them. Called by @altea/altea-translations, not by core — a route is
     * only "translatable" if something can actually store the translation.
     */
    export function start(sb: SchemaBuilder): void {
        if (sb.alreadyDefined(start))
            return;

        sb.schema.schemaCompleted.push(schema => {
            // With the casts: a part's content (`parts/content.(TextPart).textContent`) is translated under
            // the route the serializer reaches it by.
            for (const type of schema.tables.keys())
                for (const route of PropertyRoute.generateRoutes(type, false, true)) {
                    const routeType = route.translatableRouteType();
                    if (routeType != undefined)
                        registerRoute(route, routeType);
                }
        });
    }

    /** Signum's `RegisterRoute` — the manual form, for a route the decorator cannot reach. */
    export function registerRoute(route: PropertyRoute, routeType: TranslatableRouteType = "Text"): void {
        if (route.propertyRouteType !== PropertyRouteType.FieldOrProperty)
            throw new Error(`Routes of type ${route.propertyRouteType} can not be translatable`);
        if (route.fieldInfo?.typeName !== "String")
            throw new Error(`Only string routes can be translatable ('${route.toString()}')`);

        const rootCtor = route.rootType;
        let map = translateableRoutes.get(rootCtor);
        if (map == undefined)
            translateableRoutes.set(rootCtor, map = new Map());
        map.set(route.propertyString(), routeType);
    }

    /** Signum's typed `RegisterRoute<T, S>(e => e.name)`. */
    export function registerRouteFor<T extends Entity>(
        type: Type<T>, propertyString: string, routeType: TranslatableRouteType = "Text"): void {
        registerRoute(PropertyRoute.parse(type, propertyString), routeType);
    }

    /** The translatable routes of a root type (Signum's `TranslateableRoutes.GetOrThrow(type)`). */
    export function routesOf(rootCtor: Type<BaseEntity>): Map<string, TranslatableRouteType> {
        return translateableRoutes.get(rootCtor) ?? new Map();
    }

    /** Every root type that has at least one translatable route. */
    export function translatableTypes(): Type<Entity>[] {
        // Keyed by the route ROOT, which is typed as any modifiable; a translated instance is an entity row.
        return [...translateableRoutes.keys()].filter(isEntityType);
    }

    export function isTranslateable(route: PropertyRoute): boolean {
        return isActivated && translateableRoutes.get(route.rootType)?.has(route.propertyString()) === true;
    }

    export function routeType(route: PropertyRoute): TranslatableRouteType | undefined {
        return translateableRoutes.get(route.rootType)?.get(route.propertyString());
    }

    /**
     * Signum's `TranslatedFieldFunc` — the swappable resolver. @altea/altea-translations replaces it with
     * one that reads its cache for the current UI culture; the default returns the fallback, which is
     * what makes every call site safe with the module absent.
     */
    export let translatedFieldFunc: (lite: Lite<Entity>, route: PropertyRoute, fallback: string | null, rowId?: string | null) => string | null =
        (_lite, _route, fallback) => fallback;

    /**
     * Every culture's CURRENT (non-stale against `currentValue`) translation of one field of one instance,
     * read inside the caller's transaction, so what it just saved is included. For the user-asset XML,
     * which carries an asset's translations; the default, with the storage module absent, finds none.
     */
    //
    // `cached`: read the storage module's cache instead of the table — for a READ-ONLY caller (a comparison)
    // that has written nothing in its own transaction, so committed state is all it needs. The table read
    // completes every translated instance's display string, a query per type, on every call.
    export let loadInstanceTranslations: (options?: { cached?: boolean }) => Promise<InstanceTranslationLookup> =
        async () => ({ get: () => new Map() });

    /**
     * Replace the translations of one field of one instance: cultures absent from `texts` are deleted.
     * `rootType` owns `route`; `lite` and `rowId` are what `translationInstance` answers for the field — for
     * one on a `@part` row (`steps/title` of a tour), the row; in legacy mode the owner and the row's id.
     */
    export let saveInstanceTranslations: (lite: Lite<Entity>, rootType: Type<Entity>, route: string, rowId: string | null, originalText: string | null,
        texts: ReadonlyMap<string, string>) => Promise<void> = async () => { };

    /** Raised by the storage module after translations of these instances were saved or deleted. */
    export const instanceTranslationsChanged: ((instances: Lite<Entity>[]) => void | Promise<void>)[] = [];

    /**
     * Signum's `TranslatedField(lite, route, fallbackString)`. `rowId` is Signum's `TranslatedMList` /
     * `TranslatedElement` half: for a route through a collection (`Elements/Label`), which row's text.
     */
    export function translatedField(lite: Lite<Entity>, route: PropertyRoute, fallback: string | null, rowId?: string | null): string | null {
        return translatedFieldFunc(lite, route, fallback, rowId);
    }

    /**
     * Install the resolver into the JSON serializer, so every translatable field on an entity leaving the
     * server is accompanied by `<field>_translated` — the current culture's text (Signum ships the same
     * property, through a per-type JSON PropertyConverter). This is what lets a Line show the translation
     * as help text without a round-trip. @altea/altea-translations calls it from its start.
     */
    export function installSerializerHook(): void {
        setTranslatedFieldProvider((entity, route, rowId) => {
            if (!isActivated || entity.isNew)
                return undefined;
            if (translateableRoutes.get(route.rootType)?.has(route.propertyString()) !== true)
                return undefined;
            return translatedFieldFunc(entity.toLite(), route, null, rowId);
        });
    }
}

/** culture → text, for one (instance, route). */
export interface InstanceTranslationLookup {
    /** `rowId`: legacy mode's collection row (see `translationInstance`); null otherwise. */
    get(lite: Lite<Entity>, route: string, rowId: string | null, currentValue: string | null): Map<string, string>;
}
