import type { Locator, Page } from "playwright";
import { PropertyRoute } from "@altea/altea/data/propertyRoute";
import type { Type } from "@altea/altea/data/entity";
import type { CaseMainEntity } from "@altea/altea-workflow/data/Case";
import { EntityButtonContainer } from "@altea/altea-playwright/Frames/EntityButtonContainer";
import { LineContainer } from "@altea/altea-playwright/Frames/LineContainer";
import { WidgetContainer } from "@altea/altea-playwright/Frames/WidgetContainer";
import { getErrorModal } from "@altea/altea-playwright/ModalProxies/ModalProxy";
import { waitVisible, type AsyncScoped } from "@altea/altea-playwright/PlaywrightExtensions";

// Port of Signum.Playwright.Workflow's CaseFramePageProxy.cs: a case activity on its own PAGE
// (CaseFramePage.tsx), typed on the case's main entity. Nothing to close, as FramePageProxy.
export class CaseFramePageProxy<T extends CaseMainEntity> extends EntityButtonContainer<T> implements AsyncScoped {

    readonly lines: LineContainer<T>;
    readonly widgets: WidgetContainer;

    /** Signum's `OnDisposed`. */
    onDisposed: (() => Promise<void>) | undefined;

    private constructor(readonly page: Page, readonly element: Locator, readonly route: PropertyRoute) {
        super();
        this.lines = new LineContainer<T>(element, route);
        this.widgets = new WidgetContainer(element, page);
    }

    /** Signum's `CaseFramePageProxy<T>.NewAsync(page)`: wait for the page, throw its error modal if any. */
    static async create<T extends CaseMainEntity>(page: Page, rootType: Type<T>): Promise<CaseFramePageProxy<T>> {
        const element = page.locator(".normal-control").first();
        await waitVisible(element);
        await (await getErrorModal(page))?.throwErrorModal();
        const proxy = new CaseFramePageProxy<T>(page, element, PropertyRoute.root(rootType));
        await waitVisible(proxy.mainControl);
        return proxy;
    }

    async [Symbol.asyncDispose](): Promise<void> {
        await this.onDisposed?.();
    }
}
