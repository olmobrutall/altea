import { table } from "@altea/altea/server/table";
import type { int } from "@altea/altea/data/basics";
import { OrderType } from "@altea/altea/data/dynamicQueries";
import { Enum } from "@altea/altea/data/enum";
import {
    FilterGroupOperation, FilterOperation, DashboardBehaviour, PinnedFilterActive,
} from "@altea/altea/data/dynamicQueries";
import { UserAssetsImporter, syncRows, rowGuid, positionalRows } from "@altea/altea-user-assets/server/UserAssetsImportExport";
import type { IToXmlContext, IFromXmlContext } from "@altea/altea-user-assets/server/UserAssetsImportExport";
import { str, bool, toEnum, first, arr, token, A } from "@altea/altea-user-assets/server/XmlUtils";
import {
    readAttributeWithTranslations, writeAttributeWithTranslations,
} from "@altea/altea-user-assets/server/TranslationXml";
import { PinnedQueryFilterEmbedded } from "@altea/altea-user-assets/data/Queries";
import { UserQueryEntity } from "@altea/altea-user-queries/data/UserQuery";
import {
    UserChartEntity, UserChartEntity_Filter, UserChartEntity_Column, UserChartEntity_Parameter,
    UserChartEntity_CustomDrilldown,
} from "../data/UserChart";
import { ChartColumnEmbedded } from "../data/ChartColumn";
import { ChartParameterEmbedded } from "../data/ChartParameter";
import { ChartScriptSymbol, D3ChartScript, HtmlChartScript, SvgMapsChartScript, GoogleMapsChartScript } from "../data/ChartScript";

// Port of Signum's UserChartEntity.ToXml / FromXml (Signum.Chart/UserChart/UserChart.cs). altea keeps this
// OFF the isomorphic entity (System.Xml is server-only) — it registers a (de)serializer with
// UserAssetsImporter. The XML shape (element/attribute names) is preserved for round-trip compatibility.
// Mirrors UserQueryXml.server.ts. (Signum's UserChart XML does NOT include ChartTimeSeries — omitted here
// too.)

export function registerUserChartXml(): void {
    UserAssetsImporter.register<UserChartEntity>({
        elementName: "UserChart",
        create: () => UserChartEntity.create({}),
        load: async guid => (await table(UserChartEntity).filter(q(u => u.id == guid)).toArray())[0],
        save: async uc => { await uc.save(); },
        toXml,
        fromXml,
    });
}

async function toXml(uc: UserChartEntity, ctx: IToXmlContext): Promise<Record<string, unknown>> {
    const o: Record<string, unknown> = {};
    writeAttributeWithTranslations(o, "DisplayName", uc, q(u => u.displayName), ctx);
    o[A + "Query"] = uc.query.key;
    if (uc.entityType != null) o[A + "EntityType"] = (await ctx.retrieveLite(uc.entityType)).cleanName;
    o[A + "HideQuickLink"] = uc.hideQuickLink;
    if (uc.owner != null) o[A + "Owner"] = uc.owner.keyLong();
    if (uc.includeDefaultFilters != null) o[A + "IncludeDefaultFilters"] = uc.includeDefaultFilters;
    o[A + "ChartScript"] = uc.chartScript.key;
    if (uc.maxRows != null) o[A + "MaxRows"] = uc.maxRows;
    if (uc.minHeight != null) o[A + "MinHeight"] = uc.minHeight;

    if (uc.filters?.length) o["Filters"] = { Filter: uc.filters.map(f => filterXml(f, ctx)) };
    o["Columns"] = { Column: (uc.columns ?? []).map(c => ({ ...rowGuid(c), ...columnXml(c, ctx) })) };
    if (uc.parameters?.length) o["Parameters"] = { Parameter: uc.parameters.map(p => parameterXml(p.element)) };

    if (uc.customDrilldowns?.length) {
        const list: Record<string, unknown>[] = [];
        for (const d of uc.customDrilldowns) {
            const target = await ctx.retrieveLite(d.drilldown);
            list.push({ "#text": ctx.include(target) });
        }
        o["CustomDrilldowns"] = { CustomDrilldown: list };
    }
    return o;
}

function filterXml(f: UserChartEntity_Filter, ctx: IToXmlContext): Record<string, unknown> {
    const x: Record<string, unknown> = { ...rowGuid(f) };
    x[A + "Indentation"] = f.indentation;
    if (f.isGroup) {
        if (f.groupOperation != null) x[A + "GroupOperation"] = Enum.toName(FilterGroupOperation, f.groupOperation);
        if (f.token != null) x[A + "Token"] = f.token.tokenString;
    } else {
        if (f.token != null) x[A + "Token"] = f.token.tokenString;
        if (f.operation != null) x[A + "Operation"] = Enum.toName(FilterOperation, f.operation);
        if (f.valueString != null) x[A + "Value"] = f.valueString;
    }
    if (f.dashboardBehaviour != null) x[A + "DashboardBehaviour"] = Enum.toName(DashboardBehaviour, f.dashboardBehaviour);
    if (f.pinned != null) x["Pinned"] = pinnedXml(f, f.pinned, ctx);
    return x;
}

function pinnedXml(f: UserChartEntity_Filter, p: PinnedQueryFilterEmbedded, ctx: IToXmlContext): Record<string, unknown> {
    const x: Record<string, unknown> = {};
    writeAttributeWithTranslations(x, "Label", f, q(r => r.pinned!.label), ctx);
    if (p.column != null) x[A + "Column"] = p.column;
    if (p.colSpan != null) x[A + "ColSpan"] = p.colSpan;
    if (p.row != null) x[A + "Row"] = p.row;
    const active = Enum.toName(PinnedFilterActive, p.active);
    if (active !== "Always") x[A + "Active"] = active;
    if (p.splitValue) x[A + "SplitValue"] = true;
    return x;
}

function columnXml(row: UserChartEntity_Column, ctx: IToXmlContext): Record<string, unknown> {
    const c = row.element;
    const x: Record<string, unknown> = {};
    if (c.token != null) x[A + "Token"] = c.token.tokenString;
    writeAttributeWithTranslations(x, "DisplayName", row, q(r => r.element.displayName), ctx);
    if (c.format != null) x[A + "Format"] = c.format;
    if (c.orderByIndex != null) x[A + "OrderByIndex"] = c.orderByIndex;
    if (c.orderByType != null) x[A + "OrderByType"] = Enum.toName(OrderType, c.orderByType);
    return x;
}

function parameterXml(p: ChartParameterEmbedded): Record<string, unknown> {
    const x: Record<string, unknown> = { [A + "Name"]: p.name };
    if (p.value != null) x[A + "Value"] = p.value;
    return x;
}

// ---- FromXml -------------------------------------------------------------------------------------------

function fromXml(uc: UserChartEntity, xml: Record<string, unknown>, ctx: IFromXmlContext): void {
    uc.displayName = readAttributeWithTranslations(xml, "DisplayName", uc, q(u => u.displayName), ctx) ?? "";
    uc.query = ctx.getQuery(str(xml[A + "Query"])!);
    uc.entityType = xml[A + "EntityType"] != null ? ctx.getType(str(xml[A + "EntityType"])!) : null;
    uc.hideQuickLink = bool(xml[A + "HideQuickLink"]);
    uc.owner = xml[A + "Owner"] != null ? (ctx.parseLite(str(xml[A + "Owner"])!, "(UserChart).owner") ?? null) : null;
    uc.includeDefaultFilters = xml[A + "IncludeDefaultFilters"] != null ? bool(xml[A + "IncludeDefaultFilters"]) : null;
    const chartScript = str(xml[A + "ChartScript"])!;
    if (uc.chartScript?.key !== chartScript)
        uc.chartScript = ctx.symbols.tryToSymbol(ChartScriptSymbol, chartScript) ?? resolveChartScript(chartScript);
    uc.maxRows = xml[A + "MaxRows"] != null ? (Number(xml[A + "MaxRows"]) as int) : null;
    uc.minHeight = xml[A + "MinHeight"] != null ? (Number(xml[A + "MinHeight"]) as int) : null;

    uc.filters = syncRows(uc.filters ?? [], arr(xml["Filters"], "Filter"), () => new UserChartEntity_Filter(), (f, x) => fillFilter(f, x, ctx));
    uc.columns = syncRows(uc.columns ?? [], arr(xml["Columns"], "Column"), () => new UserChartEntity_Column(), (row, x) => {
        row.element = columnFromXml(x);
        row.element.displayName = readAttributeWithTranslations(x, "DisplayName", row, q(r => r.element.displayName), ctx);
    });
    uc.parameters = positionalRows(uc.parameters, arr(xml["Parameters"], "Parameter"), () => new UserChartEntity_Parameter(),
        (row, x) => { row.element = parameterFromXml(x); });
    uc.customDrilldowns = positionalRows(uc.customDrilldowns, arr(xml["CustomDrilldowns"], "CustomDrilldown"),
        () => new UserChartEntity_CustomDrilldown(),
        (row, d) => { row.drilldown = (ctx.getEntity(str(d["#text"] ?? d)!) as UserQueryEntity).toLite(); });
}

function fillFilter(f: UserChartEntity_Filter, x: Record<string, unknown>, ctx: IFromXmlContext): void {
    f.indentation = (Number(x[A + "Indentation"] ?? 0) as int);
    f.isGroup = x[A + "GroupOperation"] != null;
    if (f.isGroup) {
        const groupOperation = str(x[A + "GroupOperation"]);
        f.groupOperation = groupOperation == null ? null : toEnum(FilterGroupOperation, groupOperation);
        f.token = x[A + "Token"] != null ? token(str(x[A + "Token"])!) : null;
    } else {
        f.token = x[A + "Token"] != null ? token(str(x[A + "Token"])!) : null;
        const operation = str(x[A + "Operation"]);
        f.operation = operation == null ? null : toEnum(FilterOperation, operation);
        f.valueString = str(x[A + "Value"]) ?? null;
    }
    const dashboardBehaviour = str(x[A + "DashboardBehaviour"]);
    f.dashboardBehaviour = dashboardBehaviour == null ? null : toEnum(DashboardBehaviour, dashboardBehaviour);
    const p = x["Pinned"];
    f.pinned = p != null ? pinnedFromXml(first(p)!) : null;
    if (f.pinned != null)
        f.pinned.label = readAttributeWithTranslations(first(p)!, "Label", f, q(r => r.pinned!.label), ctx);
}

function pinnedFromXml(x: Record<string, unknown>): PinnedQueryFilterEmbedded {
    const p = PinnedQueryFilterEmbedded.create({
        label: str(x[A + "Label"]) ?? null,
        column: x[A + "Column"] != null ? (Number(x[A + "Column"]) as int) : null,
        colSpan: x[A + "ColSpan"] != null ? (Number(x[A + "ColSpan"]) as int) : null,
        row: x[A + "Row"] != null ? (Number(x[A + "Row"]) as int) : null,
        active: toEnum(PinnedFilterActive, str(x[A + "Active"]) ?? "Always"),
        splitValue: bool(x[A + "SplitValue"]),
    });
    return p;
}

function columnFromXml(x: Record<string, unknown>): ChartColumnEmbedded {
    const c = ChartColumnEmbedded.create({
        token: x[A + "Token"] != null ? token(str(x[A + "Token"])!) : null,
        displayName: str(x[A + "DisplayName"]) ?? null,
        format: str(x[A + "Format"]) ?? null,
        orderByIndex: x[A + "OrderByIndex"] != null ? (Number(x[A + "OrderByIndex"]) as int) : null,
    });
    const orderByType = str(x[A + "OrderByType"]);
    c.orderByType = orderByType == null ? null : toEnum(OrderType, orderByType);
    return c;
}

function parameterFromXml(x: Record<string, unknown>): ChartParameterEmbedded {
    const p = ChartParameterEmbedded.create({ name: str(x[A + "Name"]) ?? "", value: str(x[A + "Value"]) ?? null });
    return p;
}

// ---- small helpers -------------------------------------------------------------------------------------

// Signum's SymbolLogic<ChartScriptSymbol>.ToSymbol(key). altea resolves the declared symbol instance (which
// SymbolLogic stamped with its id at startup) by scanning the AutoInit containers.
const chartScriptsByKey: Record<string, ChartScriptSymbol> = [D3ChartScript, HtmlChartScript, SvgMapsChartScript, GoogleMapsChartScript]
    .flatMap(container => Object.values(container) as ChartScriptSymbol[])
    .reduce((acc, s) => { acc[s.key] = s; return acc; }, {} as Record<string, ChartScriptSymbol>);

function resolveChartScript(key: string): ChartScriptSymbol {
    const s = chartScriptsByKey[key];
    if (s == null)
        throw new Error(`UserChart import: chart script '${key}' is not registered`);
    return s;
}
