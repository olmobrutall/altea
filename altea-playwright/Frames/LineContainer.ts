import type { Locator, Page } from "playwright";
import type { Quoted } from "quote-transformer/quoted";
import { PropertyRoute, PropertyRouteType } from "@altea/altea/data/propertyRoute";
import type { BaseEntity, Entity, Type } from "@altea/altea/data/entity";
import type { Lite } from "@altea/altea/data/lite";
import type { Decimal, Temporal } from "@altea/altea/data/basics";
import { isPresent, waitVisible, waitPresent, waitNotVisible, waitNotPresent } from "../PlaywrightExtensions";
import { BaseLineProxy } from "../LineProxies/BaseLineProxy";
import { CheckboxLineProxy } from "../LineProxies/CheckboxLineProxy";
import { DateTimeLineProxy } from "../LineProxies/DateTimeLineProxy";
import { EnumLineProxy } from "../LineProxies/EnumLineProxy";
import { NumberLineProxy } from "../LineProxies/NumberLineProxy";
import { TimeLineProxy } from "../LineProxies/TimeLineProxy";
import { TextAreaLineProxy, TextBoxLineProxy } from "../LineProxies/TextLineProxy";
import { EntityLineProxy } from "../LineProxies/EntityLineProxy";
import { EntityComboProxy } from "../LineProxies/EntityComboProxy";
import { EntityDetailProxy } from "../LineProxies/EntityDetailProxy";
import { EntityStripProxy } from "../LineProxies/EntityStripProxy";
import { EntityRepeaterProxy } from "../LineProxies/EntityRepeaterProxy";
import { EntityTabRepeaterProxy } from "../LineProxies/EntityTabRepeaterProxy";
import { EntityTableProxy } from "../LineProxies/EntityTableProxy";
import { EntityCheckboxListProxy } from "../LineProxies/EntityCheckboxListProxy";
import { FileLineProxy } from "../LineProxies/FileLineProxy";
import { MultiFileLineProxy } from "../LineProxies/MultiFileLineProxy";
import { GuidBoxLineProxy } from "../LineProxies/GuidBoxLineProxy";
import { HtmlEditorLineProxy } from "../LineProxies/HtmlLineProxy";
import type { QueryName } from "@altea/altea/data/dynamicQuery/queryUtils";
import { queryKeyOf } from "../tokens";
import { QueryTokenBuilderProxy } from "../Search/QueryTokenBuilderProxy";
import { SearchControlProxy } from "../Search/SearchControlProxy";
import { SearchValueLineProxy } from "../Search/SearchValueLineProxy";

// Port of Signum.Playwright's Frames/LineContainer.cs — "the thing that holds lines": an entity page, an
// entity modal, a repeater row, a detail. Everything a test does to a form goes through it.
//
// The addressing scheme is Signum's and works unchanged in altea, because altea's LineBase renders the same
// two attributes: `data-property-path` (which line) and `data-changes` (a re-render counter — see
// PlaywrightExtensions), plus `data-property-route`, the whole path Signum's `data-property-path` held (see
// untypedLineLocator). A property lambda is turned into that path by altea's own PropertyRoute.addLambda,
// which reads the quote-transformer's expression tree — so `lc.textBox(a => a.shipAddress.city)` is checked
// by the compiler AND survives minification, where Signum parses the C# expression tree for the same result.
//
// altea divergences from the C# shape:
//  - C# extension methods on `ILineContainer<T>` become METHODS on the class (TypeScript has none), so
//    `lineContainer.EntityLine(a => a.Customer)` reads `lc.entityLine(a => a.customer)`.
//  - each line factory CONSTRAINS the member to what that line can edit — `textBox` takes a string member,
//    `number` a numeric one, `entityLine` an entity reference — and the proxy it returns is typed on that
//    member, so `entityLine(o => o.customer).setValue(x)` only accepts a customer. Signum's are untyped
//    (`EntityLineProxy` has `SetLiteAsync(Lite<Entity>)`), because its container is an interface and its
//    proxies are not generic.
//  - the proxies are constructed directly instead of through Signum's `.Value()` / `…ValueAsync` overload
//    pairs; each proxy has `getValue()` / `setValue(v)`, and `lc.value(…)` / `lc.setValue(…, v)` are the
//    untyped shortcuts over `autoLine`.

/** Signum's `LineLocator<S>` — the located line plus the route it was reached by. */
export interface LineLocator {
    readonly locator: Locator;
    readonly route: PropertyRoute;
}

/** A member a text line edits. */
export type TextMember = string | null;
/** A member a number line edits (`int` / `short` are branded numbers; `Decimal` is its own class). */
export type NumberMember = number | Decimal | null;
/** A member a date line edits. */
export type DateMember = Temporal.PlainDate | Temporal.PlainDateTime | null;
/** A member a time line edits. */
export type TimeMember = Temporal.PlainTime | Temporal.Duration | null;
/** A member an entity-valued line edits: a reference, a lite of one, or a `@part` / embedded. */
export type EntityMember = BaseEntity | Lite<Entity> | null;

export class LineContainer<T extends BaseEntity> {

    constructor(readonly element: Locator, readonly route: PropertyRoute) { }

    get page(): Page { return this.element.page(); }

    /** Signum's `As<S>()` — the same element, seen as a subtype (an @implementedBy pick, a mixin host). */
    // `rootStandalone`: a caller naming a `@part` here is addressing a row it already has in hand, with no
    // owner route to continue from — the same standalone case a part's own query is (PropertyRoute
    // .rootStandalone). Nothing is stored, and the per-step narrowing below matches the line's OWN member
    // either way (TypeContext.propertyPath).
    as<S extends BaseEntity>(type: Type<S>): LineContainer<S> {
        return new LineContainer<S>(this.element, PropertyRoute.rootStandalone(type));
    }

    // ---- Addressing --------------------------------------------------------------------------------

    /**
     * Signum's `LineLocator(property)`: the element of ONE line, by property lambda.
     *
     * The walk NARROWS once per step (into the embedded's line, then into the member's), which is both what
     * altea's re-rooted `data-property-path` requires and what keeps a nested `city` from matching a
     * sibling's — Signum narrows for the second reason alone.
     */
    lineLocator<S>(property: Quoted<(t: T) => S>): LineLocator {
        const route = this.route.addLambda(property as never);
        return { locator: this.untypedLineLocator(route), route };
    }

    /**
     * Signum's `UntypedLineLocator(route)` — for a route computed at runtime.
     *
     * A route of more than one step is ALSO matched by its whole property string (`data-property-route`,
     * TypeContext.propertyRoutePath), which is how Signum matched every line: a view may reach a member
     * through an embedded it never renders as a line (`ctx.subCtx(p => p.overallProgress.status)`), and
     * then the per-step walk has no `overallProgress` element to enter. Where both match, they match the
     * same line.
     */
    untypedLineLocator(route: PropertyRoute): Locator {
        const steps = routeChain(this.route, route);

        let stepped = this.element;
        for (const step of steps)
            stepped = stepped.locator(`[data-property-path='${domPath(step)}']`).first();

        if (steps.length < 2)
            return stepped;

        // A row container (`as(RowType)`) is rooted at the row, while the row's lines keep the owner's path
        // (a `@part` does not re-root), so a row matches on what follows the collection's `/`. Legacy
        // paths also write the row's `@valueField` wrapper away (PropertyRoute.isValueFieldStep): the
        // container says `Element.Status`, the line `KeyFiguresStates/Status`.
        const path = route.propertyString();
        const tails = [path];
        if (steps[0]!.fieldInfo?.isValueField === true)
            tails.push(path.substring(path.indexOf(".") + 1));

        const selector = [`[data-property-route='${path}']`, ...tails.map(t => `[data-property-route$='/${t}']`)].join(", ");
        return this.element.locator(selector).or(stepped).first();
    }

    isVisible<S>(property: Quoted<(t: T) => S>): Promise<boolean> {
        return this.lineLocator(property).locator.isVisible();
    }

    isPresent<S>(property: Quoted<(t: T) => S>): Promise<boolean> {
        return isPresent(this.lineLocator(property).locator);
    }

    async waitVisible<S>(property: Quoted<(t: T) => S>): Promise<void> {
        await waitVisible(this.lineLocator(property).locator);
    }

    async waitPresent<S>(property: Quoted<(t: T) => S>): Promise<void> {
        await waitPresent(this.lineLocator(property).locator);
    }

    async waitNotVisible<S>(property: Quoted<(t: T) => S>): Promise<void> {
        await waitNotVisible(this.lineLocator(property).locator);
    }

    async waitNotPresent<S>(property: Quoted<(t: T) => S>): Promise<void> {
        await waitNotPresent(this.lineLocator(property).locator);
    }

    /** The container of an embedded / part member: its lines are addressed from that member on. */
    subContainer<S extends BaseEntity | null>(property: Quoted<(t: T) => S>, element?: Locator): LineContainer<NonNullable<S>> {
        const { locator, route } = this.lineLocator(property);
        return new LineContainer<NonNullable<S>>(element ?? locator, route);
    }

    // ---- The lines ---------------------------------------------------------------------------------

    checkbox(property: Quoted<(t: T) => boolean>): CheckboxLineProxy {
        const { locator, route } = this.lineLocator(property);
        return new CheckboxLineProxy(locator, route);
    }

    dateTime<S extends DateMember>(property: Quoted<(t: T) => S>): DateTimeLineProxy<S> {
        const { locator, route } = this.lineLocator(property);
        return new DateTimeLineProxy<S>(locator, route);
    }

    time<S extends TimeMember>(property: Quoted<(t: T) => S>): TimeLineProxy<S> {
        const { locator, route } = this.lineLocator(property);
        return new TimeLineProxy<S>(locator, route);
    }

    /** An enum member: the proxy takes and returns the ENUM VALUE, not the member name the DOM holds. */
    enumLine<S>(property: Quoted<(t: T) => S>): EnumLineProxy<S> {
        const { locator, route } = this.lineLocator(property);
        return new EnumLineProxy<S>(locator, route);
    }

    guid(property: Quoted<(t: T) => TextMember>): GuidBoxLineProxy {
        const { locator, route } = this.lineLocator(property);
        return new GuidBoxLineProxy(locator, route);
    }

    number<S extends NumberMember>(property: Quoted<(t: T) => S>): NumberLineProxy<S> {
        const { locator, route } = this.lineLocator(property);
        return new NumberLineProxy<S>(locator, route);
    }

    htmlEditor(property: Quoted<(t: T) => TextMember>): HtmlEditorLineProxy {
        const { locator, route } = this.lineLocator(property);
        return new HtmlEditorLineProxy(locator, route);
    }

    textBox(property: Quoted<(t: T) => TextMember>): TextBoxLineProxy {
        const { locator, route } = this.lineLocator(property);
        return new TextBoxLineProxy(locator, route);
    }

    textArea(property: Quoted<(t: T) => TextMember>): TextAreaLineProxy {
        const { locator, route } = this.lineLocator(property);
        return new TextAreaLineProxy(locator, route);
    }

    file<S>(property: Quoted<(t: T) => S>): FileLineProxy {
        const { locator, route } = this.lineLocator(property);
        return new FileLineProxy(locator, route);
    }

    multiFile<S>(property: Quoted<(t: T) => S[]>): MultiFileLineProxy {
        const { locator, route } = this.lineLocator(property);
        return new MultiFileLineProxy(locator, route);
    }

    entityLine<S extends EntityMember>(property: Quoted<(t: T) => S>): EntityLineProxy<S> {
        const { locator, route } = this.lineLocator(property);
        return new EntityLineProxy<S>(locator, route);
    }

    entityCombo<S extends EntityMember>(property: Quoted<(t: T) => S>): EntityComboProxy<S> {
        const { locator, route } = this.lineLocator(property);
        return new EntityComboProxy<S>(locator, route);
    }

    entityDetail<S extends EntityMember>(property: Quoted<(t: T) => S>): EntityDetailProxy<S> {
        const { locator, route } = this.lineLocator(property);
        return new EntityDetailProxy<S>(locator, route);
    }

    entityStrip<S extends BaseEntity | Lite<Entity>>(property: Quoted<(t: T) => S[]>): EntityStripProxy<S> {
        const { locator, route } = this.lineLocator(property);
        return new EntityStripProxy<S>(locator, route);
    }

    entityRepeater<S extends BaseEntity>(property: Quoted<(t: T) => S[]>): EntityRepeaterProxy<S> {
        const { locator, route } = this.lineLocator(property);
        return new EntityRepeaterProxy<S>(locator, route);
    }

    entityTabRepeater<S extends BaseEntity>(property: Quoted<(t: T) => S[]>): EntityTabRepeaterProxy<S> {
        const { locator, route } = this.lineLocator(property);
        return new EntityTabRepeaterProxy<S>(locator, route);
    }

    entityTable<S extends BaseEntity>(property: Quoted<(t: T) => S[]>): EntityTableProxy<S> {
        const { locator, route } = this.lineLocator(property);
        return new EntityTableProxy<S>(locator, route);
    }

    entityCheckboxList<S extends BaseEntity | Lite<Entity>>(property: Quoted<(t: T) => S[]>): EntityCheckboxListProxy<S> {
        const { locator, route } = this.lineLocator(property);
        return new EntityCheckboxListProxy<S>(locator, route);
    }

    /** Signum's `AutoLine` — the proxy that FITS the route's type (see BaseLineProxy.autoLine). */
    autoLine<S>(property: Quoted<(t: T) => S>): BaseLineProxy {
        const { locator, route } = this.lineLocator(property);
        return BaseLineProxy.autoLine(locator, route);
    }

    /** Read whatever the line at this route holds (Signum's `AutoLineValueAsync` getter). */
    value<S>(property: Quoted<(t: T) => S>): Promise<unknown> {
        return this.autoLine(property).getValueUntyped();
    }

    /** Write it (Signum's `AutoLineValueAsync` setter). */
    setValue<S>(property: Quoted<(t: T) => S>, value: S): Promise<void> {
        return this.autoLine(property).setValueUntyped(value);
    }

    queryTokenBuilder<S>(property: Quoted<(t: T) => S>): QueryTokenBuilderProxy {
        return new QueryTokenBuilderProxy(this.lineLocator(property).locator);
    }

    // ---- Tabs --------------------------------------------------------------------------------------

    /**
     * Signum's `SelectTabAsync(eventKey)` — click a react-bootstrap tab and wait for it to be active.
     *
     * No `.nav-item` step: react-bootstrap renders a Tab's link directly under `.nav-tabs` unless it is
     * given a Nav.Item of its own, and a tab strip built that way matched nothing at all.
     */
    async selectTab(eventKey: string): Promise<this> {
        const tab = this.element.locator(`.nav-tabs .nav-link[data-rr-ui-event-key='${eventKey}']`);
        await tab.click();
        await waitVisible(this.element.locator(".nav-tabs .nav-link.active"));
        return this;
    }

    // ---- Embedded searches -------------------------------------------------------------------------

    /** The SearchControl of this query inside the container; `getSearchControl` also waits for its first search. */
    searchControl<Q extends BaseEntity>(queryName: Type<Q> & QueryName): SearchControlProxy<Q> {
        return new SearchControlProxy<Q>(this.element.locator(`div.sf-search-control[data-query-key='${queryKeyOf(queryName)}']`), queryName);
    }

    async getSearchControl<Q extends BaseEntity>(queryName: Type<Q> & QueryName): Promise<SearchControlProxy<Q>> {
        const sc = this.searchControl(queryName);
        await sc.waitInitialSearchCompleted();
        return sc;
    }

    getSearchValueLine(queryName: QueryName): SearchValueLineProxy {
        return new SearchValueLineProxy(this.element.locator(`[data-value-query-key='${queryKeyOf(queryName)}']`));
    }
}

/**
 * What the line of this step renders as `data-property-path`: the last member of its property string, as
 * TypeContext.propertyPath does — so it is PascalCase when the app uses legacy (Signum) property paths.
 */
function domPath(step: PropertyRoute): string {
    if (step.propertyRouteType !== PropertyRouteType.FieldOrProperty)
        return step.member;
    const path = step.propertyString();
    const cut = Math.max(path.lastIndexOf("."), path.lastIndexOf("/"));
    return cut < 0 ? path : path.substring(cut + 1);
}

/**
 * Every FIELD step from `from` (exclusive) down to `to` (INCLUSIVE) — one narrowing per rendered line (see
 * the header). `Item` / `LiteEntity` steps are skipped: they render no line of their own (a collection's
 * rows are addressed by the repeater / table proxy, and a Lite's entity is the same line).
 *
 * `toString()`, not `propertyString()`: the ROOT route has no property string (it throws), and the
 * container's route IS a root whenever the container is a page or a modal.
 */
function routeChain(from: PropertyRoute, to: PropertyRoute): PropertyRoute[] {
    const steps: PropertyRoute[] = [];
    const stop = from.toString();
    for (let r: PropertyRoute | undefined = to; r != null && r.toString() !== stop; r = r.parent)
        if (r.propertyRouteType === PropertyRouteType.FieldOrProperty || r.propertyRouteType === PropertyRouteType.Mixin)
            steps.unshift(r);
    return steps;
}
