import type { Locator } from "playwright";
import { PropertyRoute } from "@altea/altea/data/propertyRoute";
import type { Type } from "@altea/altea/data/entity";
import type { CaseMainEntity } from "@altea/altea-workflow/data/Case";
import { EntityButtonContainer } from "@altea/altea-playwright/Frames/EntityButtonContainer";
import { LineContainer } from "@altea/altea-playwright/Frames/LineContainer";
import { MessageModalProxy } from "@altea/altea-playwright/ModalProxies/ModalProxy";
import { isPresent, waitFor, waitVisible, type AsyncScoped } from "@altea/altea-playwright/PlaywrightExtensions";

// Port of Signum.Playwright.Workflow's CaseFrameModalProxy.cs: a case activity opened in a MODAL
// (CaseFrameModal.tsx), typed on the case's main entity.
//
// A SCOPE like FrameModalProxy. Leaving it closes the modal the way Signum's DisposeAsync does, which differs
// from FrameModalProxy on purpose: it keeps clicking the header's ✕ until the modal is gone and answers a
// confirmation with YES, not NO.
export class CaseFrameModalProxy<T extends CaseMainEntity> extends EntityButtonContainer<T> implements AsyncScoped {

    readonly lines: LineContainer<T>;

    /** Signum's `AvoidClose`: set it when the body closed the modal itself. */
    avoidClose = false;

    /** Signum's `Disposing`: what the opener awaits once the modal is gone. */
    disposing: ((okPressed: boolean) => Promise<void>) | undefined;

    private constructor(readonly modal: Locator, readonly route: PropertyRoute) {
        super();
        this.lines = new LineContainer<T>(modal, route);
    }

    /** Signum's `CaseFrameModalProxy<T>.NewAsync(modal, route)` and `AsCaseFrameModal<T>()`. */
    static async create<T extends CaseMainEntity>(modal: Locator, rootTypeOrRoute: Type<T> | PropertyRoute): Promise<CaseFrameModalProxy<T>> {
        const route = rootTypeOrRoute instanceof PropertyRoute ? rootTypeOrRoute : PropertyRoute.root(rootTypeOrRoute);
        const proxy = new CaseFrameModalProxy<T>(modal, route);
        await waitVisible(proxy.mainControl);
        return proxy;
    }

    override get element(): Locator { return this.modal; }

    get closeButton(): Locator { return this.modal.locator(".modal-header button.btn-close").first(); }

    /** Signum's `DisposeAsync`. */
    async [Symbol.asyncDispose](): Promise<void> {
        if (!this.avoidClose) {
            const page = this.modal.page();
            await waitFor(async () => {
                if (!await this.modal.isVisible())
                    return true;

                if (!await this.closeButton.isVisible())
                    return true;

                await this.closeButton.click();

                const message = page.locator(".modal.fade.show .message-modal").last();
                if (await isPresent(message))
                    await new MessageModalProxy(message.locator("xpath=ancestor::div[contains(@class,'modal')][1]")).click("yes");

                return false;
            }, "the case modal to close");
        }

        await this.disposing?.(false);
    }
}
