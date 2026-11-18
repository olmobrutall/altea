import type { Locator, Page } from "playwright";
import type { BaseEntity, Type } from "@altea/altea/data/entity";
import type { QueryName } from "@altea/altea/data/dynamicQuery/queryUtils";
import { captureModal, scope, type Scope } from "../PlaywrightExtensions";
import type { SearchModalProxy } from "../Search/SearchModalProxy"; // lazily imported below (cycle)

// Port of Signum.Playwright's Frames/WidgetContainer.cs (Widgets.tsx) — the frame's widget bar and the
// quick links in it. A quick link is addressed by its KEY: QuickLink.toDropDownItem renders `data-key`.
export class WidgetContainer {

    constructor(readonly element: Locator, readonly page: Page) { }

    get widgetContainer(): Locator { return this.element.locator(".sf-widgets"); }

    async quickLinkClick(key: string): Promise<Locator> {
        const element = await this.openQuickLinks(key);
        await element.click();
        return element;
    }

    quickLinkClickSearch<E extends BaseEntity>(key: string, queryName: Type<E> & QueryName): Scope<SearchModalProxy<E>> {
        return scope((async () => {
            const element = await this.openQuickLinks(key);
            const modal = await captureModal(this.page, () => element.click());
            const { SearchModalProxy } = await import("../Search/SearchModalProxy");
            return await SearchModalProxy.create<E>(modal, queryName);
        })());
    }

    private async openQuickLinks(key: string): Promise<Locator> {
        const ql = this.widgetContainer.locator(".dropdown .sf-quicklinks");
        await ql.click();
        return ql.locator("xpath=..").locator(`.dropdown-menu a[data-key='${key}']`);
    }
}
