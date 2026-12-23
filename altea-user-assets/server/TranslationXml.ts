import type { Quoted } from "quote-transformer/quoted";
import type { Entity, Type } from "@altea/altea/data/entity";
import { PropertyRoute, PropertyRouteType, isOwnedPart, translationInstance, usingLegacyPropertyPaths } from "@altea/altea/data/propertyRoute";
import { getLambdaMembers } from "@altea/altea/data/lambdaMembers";
import { PropertyRouteTranslationLogic, type InstanceTranslationLookup } from "@altea/altea/server/propertyRouteTranslation";
import { A } from "./XmlUtils";

// A translatable field written next to its translations, one per culture that has a CURRENT one (a stale
// translation, made against an older text, is not written):
//     DisplayName="Next orders" DisplayName_es="Próximos pedidos" DisplayName_de="Nächste Bestellungen"
// or, for a field written as an element (multi-line text), sibling elements <Description_de>…</Description_de>.
// The entity passed in is the one holding the field — the asset, a row, a part's content — and the field is
// the lambda, so an embedded field reads `q(f => f.pinned!.label)` on its row. A row's field is translated
// under the route its OWNER registers (`steps/title` of a tour), on the row itself. LEGACY MODE stores it as
// Signum does: on the owner — the asset the context is serializing (`ctx.asset`) — with the row's id as the
// rowId (see PropertyRoute's translationInstance).

type Field<T extends Entity> = Quoted<(entity: T) => string | null>;

/** Where a field's translations are stored: `path` is a route of `rootType`, `throughPart` when it is
 *  reached through a `@part` (in legacy mode the instance is then the owner and the part's id the rowId). */
interface TranslatedRoute {
    rootType: Type<Entity>;
    path: string;
    throughPart: boolean;
}

/** The context half the translation helpers need: the asset being written or read (used in legacy mode). */
export interface TranslationOwnerContext {
    readonly asset?: Entity;
}

/** The stored key of `entity`'s field. Only once the entity (and in legacy mode its asset) is saved. */
function instanceOf(entity: Entity, route: TranslatedRoute, ctx: TranslationOwnerContext): { owner: Entity; rowId: string | null } {
    if (!route.throughPart || !usingLegacyPropertyPaths())
        return { owner: entity, rowId: null };
    if (ctx.asset == undefined)
        throw new Error(`The translations of '${route.path}' belong to the ${route.rootType.name} that owns this ${entity.constructor.name}, and the context names no asset`);
    if (ctx.asset.constructor !== route.rootType)
        throw new Error(`The translations of '${route.path}' belong to a ${route.rootType.name}, and the context's asset is a ${ctx.asset.constructor.name}`);
    const { instance, rowId } = translationInstance<Entity>(ctx.asset, entity);
    return { owner: instance, rowId };
}

const culturePattern = /^[a-z]{2,3}(?:-[A-Za-z0-9]+)*$/;

function translatedRoute<T extends Entity>(entity: T, field: Field<T>): TranslatedRoute | undefined {
    if (!PropertyRouteTranslationLogic.isActivated)
        return undefined;
    const type = entity.getType();
    if (!isOwnedPart(type)) {
        const route = PropertyRoute.root(type).addLambda(field);
        return PropertyRouteTranslationLogic.isTranslateable(route) ? { rootType: type, path: route.propertyString(), throughPart: false } : undefined;
    }
    return partRoutes().get(type)?.get(getLambdaMembers(field).map(m => m.name).join("."));
}

// part type → member path inside the part → the owner's registered route. Built once, after the schema.
let partRoutesCache: Map<Type<Entity>, Map<string, TranslatedRoute>> | undefined;
function partRoutes(): Map<Type<Entity>, Map<string, TranslatedRoute>> {
    if (partRoutesCache != undefined)
        return partRoutesCache;
    const result = new Map<Type<Entity>, Map<string, TranslatedRoute>>();
    for (const [rootType, routes] of PropertyRouteTranslationLogic.translateableRoutes)
        for (const path of routes.keys()) {
            // The innermost step that enters a part: a collection's element, or the cast of a polymorphic one.
            let step = PropertyRoute.parse(rootType, path).parent;
            while (step != undefined && step.propertyRouteType !== PropertyRouteType.MListItems && step.propertyRouteType !== PropertyRouteType.Cast)
                step = step.parent;
            const part = step?.type.typeInfos()[0]?.ctor as Type<Entity> | undefined;
            if (step == undefined || part == undefined || !isOwnedPart(part))
                continue;
            const member = path.slice(step.propertyString().length).replace(/^[./]/, "");
            (result.get(part) ?? result.set(part, new Map()).get(part)!).set(member, { rootType: rootType as Type<Entity>, path, throughPart: true });
        }
    return partRoutesCache = result;
}

function translationsOf<T extends Entity>(entity: T, field: Field<T>, value: string, ctx: ToContext): [string, string][] {
    if (entity.isNew)
        return [];
    const route = translatedRoute(entity, field);
    if (route == undefined)
        return [];
    const { owner, rowId } = instanceOf(entity, route, ctx);
    if (owner.isNew)
        return [];
    return [...ctx.translations.get(owner.toLite(), route.path, rowId, value)]
        .filter(([, text]) => text !== "")
        .sort(([a], [b]) => a.localeCompare(b));
}

type ToContext = TranslationOwnerContext & { readonly translations: InstanceTranslationLookup };
type FromContext = TranslationOwnerContext & { readonly translations: TranslationQueue };

export function writeAttributeWithTranslations<T extends Entity>(x: Record<string, unknown>, name: string,
    entity: T, field: Quoted<(entity: T) => string | null>, ctx: ToContext): void {
    const value = field(entity);
    if (value == null)
        return;
    x[A + name] = value;
    for (const [culture, text] of translationsOf(entity, field, value, ctx))
        x[`${A}${name}_${culture}`] = text;
}

export function writeElementWithTranslations<T extends Entity>(x: Record<string, unknown>, name: string,
    entity: T, field: Quoted<(entity: T) => string | null>, ctx: ToContext): void {
    const value = field(entity);
    if (value == null)
        return;
    x[name] = value;
    for (const [culture, text] of translationsOf(entity, field, value, ctx))
        x[`${name}_${culture}`] = text;
}

/** The attribute's value; its translations are queued on the context, saved once the entity is. */
export function readAttributeWithTranslations<T extends Entity>(x: Record<string, unknown>, name: string,
    entity: T, field: Quoted<(entity: T) => string | null>, ctx: FromContext): string | null {
    const value = textOf(x[A + name]);
    ctx.translations.set(entity, translatedRoute(entity, field), ctx, value, suffixed(x, A + name + "_"));
    return value;
}

export function readElementWithTranslations<T extends Entity>(x: Record<string, unknown>, name: string,
    entity: T, field: Quoted<(entity: T) => string | null>, ctx: FromContext): string | null {
    const value = textOf(x[name]);
    ctx.translations.set(entity, translatedRoute(entity, field), ctx, value, suffixed(x, name + "_"));
    return value;
}

function suffixed(x: Record<string, unknown>, prefix: string): Map<string, string> {
    const result = new Map<string, string>();
    for (const [key, v] of Object.entries(x)) {
        if (!key.startsWith(prefix))
            continue;
        const culture = key.slice(prefix.length);
        const text = textOf(v);
        if (culturePattern.test(culture) && text != null && text !== "")
            result.set(culture, text);
    }
    return result;
}

// An attribute is a scalar; an element is an array (the parser's isArray), of a string or of { "#text" }.
function textOf(v: unknown): string | null {
    const one = Array.isArray(v) ? v[0] : v;
    if (one == null)
        return null;
    if (typeof one === "object")
        return (one as Record<string, unknown>)["#text"] == null ? "" : String((one as Record<string, unknown>)["#text"]);
    return String(one);
}

/**
 * The translations an import READ, applied once their entities are saved (a new row has no id before).
 * A field read with no translations still replaces what the database has, deleting them.
 */
export class TranslationQueue {
    private readonly items: { entity: Entity; route: TranslatedRoute; ctx: TranslationOwnerContext; original: string | null; texts: Map<string, string> }[] = [];

    set(entity: Entity, route: TranslatedRoute | undefined, ctx: TranslationOwnerContext, original: string | null, texts: Map<string, string>): void {
        if (route != undefined)
            this.items.push({ entity, route, ctx: { asset: ctx.asset }, original, texts });
    }

    async save(): Promise<void> {
        for (const i of this.items.splice(0)) {
            const { owner, rowId } = instanceOf(i.entity, i.route, i.ctx);
            await PropertyRouteTranslationLogic.saveInstanceTranslations(owner.toLite(), i.route.rootType, i.route.path, rowId, i.original, i.texts);
        }
    }

    /** Whether saving would change what the database has. Read-only, so from the translations cache. */
    async differs(): Promise<boolean> {
        if (this.items.length == 0)
            return false;
        const current = await PropertyRouteTranslationLogic.loadInstanceTranslations({ cached: true });
        return this.items.some(i => {
            const { owner, rowId } = instanceOf(i.entity, i.route, i.ctx);
            return owner.isNew || i.entity.isNew
                || !sameTexts(current.get(owner.toLite(), i.route.path, rowId, i.original), i.original == null ? new Map() : i.texts);
        });
    }
}

function sameTexts(a: Map<string, string>, b: Map<string, string>): boolean {
    return a.size === b.size && [...a].every(([culture, text]) => b.get(culture) === text);
}
