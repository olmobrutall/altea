import { table } from "@altea/altea/server/table";
import { PropertyRouteLogic } from "@altea/altea/server/propertyRouteLogic";
import { SymbolLogic } from "@altea/altea/server/symbolLogic";
import type { TypeCaches } from "@altea/altea/server/typeLogic";
import { TourTriggerLogic } from "@altea/altea/server/tourTriggerLogic";
import { Enum } from "@altea/altea/data/enum";
import { Lite } from "@altea/altea/data/lite";
import type { Entity } from "@altea/altea/data/entity";
import { TypeEntity } from "@altea/altea/data/typeEntity";
import type { PropertyRouteEntity } from "@altea/altea/data/propertyRouteEntity";
import { QueryEntity } from "@altea/altea/data/queryEntity";
import { TourTriggerSymbol } from "@altea/altea/data/tourTrigger";
import { UserAssetsImporter, positionalRows } from "@altea/altea-user-assets/server/UserAssetsImportExport";
import {
    readAttributeWithTranslations, readElementWithTranslations, writeAttributeWithTranslations, writeElementWithTranslations,
} from "@altea/altea-user-assets/server/TranslationXml";
import type { IToXmlContext, IFromXmlContext } from "@altea/altea-user-assets/server/UserAssetsImportExport";
import { list, A } from "@altea/altea-user-assets/server/XmlUtils";
import {
    TourEntity, TourStepEntity, CssStepEntity, CssStepType, ClickTrigger, PopoverAlign, PopoverSide,
} from "../data/Tour";

// XML is kept OFF the isomorphic entity — the (de)serializer registers with UserAssetsImporter, as every
// other altea user asset does — and the element/attribute names are preserved, so a Tour file exported by
// either framework imports into the other.
//
// `Property` is written as the route's PATH and resolved back through `PropertyRouteLogic.toPropertyRouteEntity`
// — up front, once per distinct path, because `positionalRows` fills the rows synchronously.
//
// A `ToolbarContent` pointing at a PermissionSymbol is not supported: `CssStepEntity` declares
// `@implementedBy(QueryEntity)` only, matching what the tour editor can actually pick.
//
// See port/Tour.md.

export namespace TourXml {

    export function start(): void {
        UserAssetsImporter.register<TourEntity>({
            elementName: "Tour",
            create: () => TourEntity.create({}),
            load: async guid => (await table(TourEntity).filter(q(t => t.id == guid)).toArray())[0],
            save: async t => { await t.save(); },
            toXml,
            fromXml,
        });
    }
}

async function toXml(tour: TourEntity, ctx: IToXmlContext): Promise<Record<string, unknown>> {
    const o: Record<string, unknown> = {};
    o[A + "Trigger"] = await triggerToXml(tour.trigger, ctx);
    o[A + "ShowProgress"] = tour.showProgress;
    o[A + "Animate"] = tour.animate;
    o[A + "ShowCloseButton"] = tour.showCloseButton;

    const steps: Record<string, unknown>[] = [];
    for (const s of tour.steps)
        steps.push(await stepToXml(s, ctx));
    if (steps.length)
        o["TourStep"] = steps;

    return o;
}

// The `triggerValue` ladder: a TypeEntity is its CleanName, a symbol its Key, another user asset
// "CleanType|guid" — so the file is readable and portable across databases.
async function triggerToXml(trigger: Lite<Entity>, ctx: IToXmlContext): Promise<string> {
    if (trigger.entityType === TypeEntity)
        return (await ctx.retrieveLite(trigger as Lite<TypeEntity>)).cleanName;
    if (trigger.entityType === TourTriggerSymbol)
        return (await ctx.retrieveLite(trigger as Lite<TourTriggerSymbol>)).key;
    const cleanName = trigger.entityType.name.replace(/Entity$/, "");
    return `${cleanName}|${trigger.id}`;
}

async function stepToXml(s: TourStepEntity, ctx: IToXmlContext): Promise<Record<string, unknown>> {
    const o: Record<string, unknown> = {};
    writeAttributeWithTranslations(o, "Title", s, q(t => t.title), ctx);
    if (s.side != null) o[A + "Side"] = Enum.toName(PopoverSide, s.side);
    if (s.align != null) o[A + "Align"] = Enum.toName(PopoverAlign, s.align);
    if (s.click != null) o[A + "Click"] = Enum.toName(ClickTrigger, s.click);
    writeElementWithTranslations(o, "Description", s, q(t => t.description), ctx);

    const cssSteps: Record<string, unknown>[] = [];
    for (const cs of s.cssSteps)
        cssSteps.push(await cssStepToXml(cs, ctx));
    if (cssSteps.length)
        o["CssStep"] = cssSteps;

    return o;
}

async function cssStepToXml(cs: CssStepEntity, ctx: IToXmlContext): Promise<Record<string, unknown>> {
    const o: Record<string, unknown> = {};
    o[A + "Type"] = Enum.toName(CssStepType, cs.type);
    if (cs.cssSelector != null) o[A + "CssSelector"] = cs.cssSelector;
    if (cs.property != null) o[A + "Property"] = cs.property.path;
    if (cs.toolbarContent != null) o[A + "ToolbarContent"] = await toolbarContentToXml(cs.toolbarContent, ctx);
    if (cs.dashboardPart != null) o[A + "DashboardPart"] = cs.dashboardPart;
    if (cs.tableColumn != null) o[A + "TableColumn"] = cs.tableColumn;
    return o;
}

async function toolbarContentToXml(lite: Lite<Entity>, ctx: IToXmlContext): Promise<string> {
    if (lite.entityType === QueryEntity)
        return (await ctx.retrieveLite(lite as Lite<QueryEntity>)).key;
    const cleanName = lite.entityType.name.replace(/Entity$/, "");
    return `${cleanName}|${lite.id}`;
}

async function fromXml(tour: TourEntity, xml: Record<string, unknown>, ctx: IFromXmlContext): Promise<void> {
    tour.trigger = triggerFromXml(String(xml[A + "Trigger"]), ctx);

    // The same ladder in reverse: a "Property" step's route is rooted at the
    // trigger's type — given directly by a Lite<TypeEntity> trigger, or by the type a TourTriggerSymbol is
    // registered for. Any other trigger (a dashboard, a user query) offers no property steps, hence null.
    const rootType = triggerRootType(tour.trigger, ctx);
    const routes = new Map<string, PropertyRouteEntity>();
    if (rootType != null)
        for (const sx of list(xml["TourStep"]))
            for (const cx of list(sx["CssStep"]))
                if (cx[A + "Property"] != null && !routes.has(String(cx[A + "Property"])))
                    routes.set(String(cx[A + "Property"]), await PropertyRouteLogic.toPropertyRouteEntity(rootType, String(cx[A + "Property"])));
    tour.showProgress = xml[A + "ShowProgress"] === true || xml[A + "ShowProgress"] === "true";
    tour.animate = xml[A + "Animate"] == null || xml[A + "Animate"] === true || xml[A + "Animate"] === "true";
    tour.showCloseButton = xml[A + "ShowCloseButton"] == null || xml[A + "ShowCloseButton"] === true || xml[A + "ShowCloseButton"] === "true";

    tour.steps = positionalRows(tour.steps, list(xml["TourStep"]), () => TourStepEntity.create({}), (s, sx) => {
        s.title = readAttributeWithTranslations(sx, "Title", s, q(t => t.title), ctx) ?? "";
        s.side = sx[A + "Side"] == null ? null : Enum.toValue(PopoverSide, String(sx[A + "Side"]) as never);
        s.align = sx[A + "Align"] == null ? null : Enum.toValue(PopoverAlign, String(sx[A + "Align"]) as never);
        s.click = sx[A + "Click"] == null ? null : Enum.toValue(ClickTrigger, String(sx[A + "Click"]) as never);
        s.description = readElementWithTranslations(sx, "Description", s, q(t => t.description), ctx) ?? "";
        s.cssSteps = positionalRows(s.cssSteps, list(sx["CssStep"]), () => CssStepEntity.create({}),
            (cs, cx) => fillCssStep(cs, cx, ctx, routes));
    });
}

function triggerRootType(trigger: Lite<Entity>, ctx: IFromXmlContext): TypeEntity | null {
    if (trigger.entityType === TypeEntity)
        return ctx.typeCaches.idToEntity(trigger.id!) ?? null;

    if (trigger.entityType === TourTriggerSymbol) {
        const symbol = ctx.symbols.tryToSymbol(TourTriggerSymbol, trigger.toString());
        const ctor = symbol == null ? undefined : TourTriggerLogic.getTriggerType(symbol);
        return ctor == undefined ? null : ctx.typeCaches.tryTypeToEntity(ctor) ?? null;
    }

    return null;
}

function fillCssStep(cs: CssStepEntity, cx: Record<string, unknown>, ctx: IFromXmlContext, routes: Map<string, PropertyRouteEntity>): void {
    cs.type = Enum.toValue(CssStepType, String(cx[A + "Type"]) as never);
    cs.cssSelector = cx[A + "CssSelector"] == null ? null : String(cx[A + "CssSelector"]);
    cs.property = cx[A + "Property"] == null ? null : routes.get(String(cx[A + "Property"])) ?? null;
    cs.dashboardPart = cx[A + "DashboardPart"] == null ? null : String(cx[A + "DashboardPart"]);
    cs.tableColumn = cx[A + "TableColumn"] == null ? null : String(cx[A + "TableColumn"]);

    const content = cx[A + "ToolbarContent"] == null ? null : String(cx[A + "ToolbarContent"]);
    cs.toolbarContent = content == null ? null
        : content.includes("|") ? ctx.getEntity(content.substring(content.indexOf("|") + 1)).toLite()
            : ctx.getQuery(content).toLite();
}

function triggerFromXml(value: string, ctx: IFromXmlContext): Lite<Entity> {
    if (value.includes("|")) {
        // "CleanType|guid" — another user asset in (or already imported from) the same file.
        const guid = value.substring(value.indexOf("|") + 1);
        return ctx.getEntity(guid).toLite();
    }

    const type = ctx.tryGetType(value);
    if (type != null)
        return type as Lite<Entity>;

    const symbol = ctx.symbols.tryToSymbol(TourTriggerSymbol, value);
    if (symbol != null)
        return symbol.toLite();

    throw new Error(`Trigger '${value}' not found`);
}
