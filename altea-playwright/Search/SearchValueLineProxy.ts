import type { Locator } from "playwright";
import type { Entity, Type } from "@altea/altea/data/entity";
import { captureOnClick, scope, type Scope } from "../PlaywrightExtensions";
import { SelectorModalProxy } from "../ModalProxies/ModalProxy";
import type { FrameModalProxy } from "../Frames/FrameModalProxy"; // lazily imported below (cycle)

// Port of Signum.Playwright's Search/SearchValueLineProxy.cs (SearchValueLine.tsx).
export class SearchValueLineProxy {

    constructor(readonly element: Locator) { }

    get countSearch(): Locator { return this.element.locator(".count-search"); }

    get findButton(): Locator { return this.element.locator(".sf-line-button.sf-find"); }

    get createButton(): Locator { return this.element.locator(".sf-line-button.sf-create"); }

    createModal<E extends Entity>(type: Type<E>): Scope<FrameModalProxy<E>> {
        return scope((async () => {
            let popup = await captureOnClick(this.createButton);

            if (await SelectorModalProxy.is(popup))
                popup = await new SelectorModalProxy(popup).selectAndCapture(type);

            const { FrameModalProxy } = await import("../Frames/FrameModalProxy");
            return await FrameModalProxy.create<E>(popup, type);
        })());
    }
}
