import type { Locator, Page } from "playwright";
import type { BaseEntity, Entity, Type } from "@altea/altea/data/entity";
import { Lite } from "@altea/altea/data/lite";
import type { QueryName } from "@altea/altea/data/dynamicQuery/queryUtils";
import { captureModal, captureOnClick, isPresent, scope, waitNotPresent, waitVisible, type AsyncScoped, type Scope } from "../PlaywrightExtensions";
import { cleanNameOf } from "../tokens";
import type { FrameModalProxy } from "../Frames/FrameModalProxy"; // lazily imported below (cycle)
import type { SearchModalProxy } from "../Search/SearchModalProxy"; // lazily imported below (cycle)

// Port of Signum.Playwright's ModalProxies/*.cs — the shared base plus the three modals a test bumps into
// that are NOT an entity frame: the message box, the type selector and the error dialog.
export class ModalProxy implements AsyncScoped {

    constructor(readonly modal: Locator) { }

    afterClose: (() => Promise<void>) | undefined;

    /** Set it when the body closed the modal itself. */
    avoidClose = false;

    protected exception: unknown;
    onException(error: unknown): void { this.exception = error; }

    async [Symbol.asyncDispose](): Promise<void> {
        if (!this.avoidClose && this.exception == null) {
            try {
                if (await this.modal.isVisible() && await this.closeButton.isVisible())
                    await this.closeButton.click();
            } catch { /* best effort on the way out */ }

            await this.waitForClose();
        }

        await this.disposing?.(this.okPressed);
        await this.afterClose?.();
    }

    /** What the OPENER wants to await once the modal is gone (typically the re-render of the line that
     *  opened it). Wired by the proxy that opened it. */
    disposing: ((okPressed: boolean) => Promise<void>) | undefined;

    get header(): Locator { return this.modal.locator(".modal-header"); }
    get title(): Locator { return this.modal.locator(".modal-title"); }
    get body(): Locator { return this.modal.locator(".modal-body"); }
    get closeButton(): Locator { return this.modal.locator(".modal-header button.btn-close").first(); }
    get okButton(): Locator { return this.modal.locator(".sf-entity-button.sf-ok-button"); }

    titleText(): Promise<string> { return this.title.innerText(); }
    bodyText(): Promise<string> { return this.body.innerText(); }

    async waitVisible(): Promise<void> { await waitVisible(this.modal); }

    /** OK opens ANOTHER entity modal, which inherits this one's `disposing`. */
    okWaitFrameModal<E extends BaseEntity>(type: Type<E>): Scope<FrameModalProxy<E>> {
        return scope((async () => {
            const newModal = await captureOnClick(this.okButton);
            const disposing = this.disposing;
            this.disposing = undefined;
            const { FrameModalProxy } = await import("../Frames/FrameModalProxy");
            const result = await FrameModalProxy.create<E>(newModal, type);
            result.disposing = disposing;
            return result;
        })());
    }

    okWaitSearchModal<E extends BaseEntity>(queryName: Type<E> & QueryName): Scope<SearchModalProxy<E>> {
        return scope((async () => {
            const newModal = await captureOnClick(this.okButton);
            const disposing = this.disposing;
            this.disposing = undefined;
            const { SearchModalProxy } = await import("../Search/SearchModalProxy");
            const result = await SearchModalProxy.create<E>(newModal, queryName);
            result.disposing = disposing;
            return result;
        })());
    }

    okPressed = false;

    async okWaitClosed(consumeAlert = false): Promise<void> {
        await this.okButton.click();

        if (consumeAlert) {
            const alert = await getMessageModal(this.modal.page());
            if (alert != null)
                await alert.button("ok").click();
        }

        await this.waitForClose();
        this.okPressed = true;
    }

    okWaitClosedCapture(consumeAlert = false): Promise<Locator> {
        return captureModal(this.modal.page(), () => this.okWaitClosed(consumeAlert));
    }

    async waitForClose(): Promise<void> {
        await this.modal.waitFor({ state: "hidden" });
    }

    async close(): Promise<void> {
        await this.closeButton.click();
        await waitNotPresent(this.modal);
    }
}

export type MessageModalButton = "yes" | "no" | "ok" | "cancel";

/** The OK / Yes-No dialog (`MessageModal.tsx`). */
export class MessageModalProxy extends ModalProxy {

    /** A button by its `name` (MessageModal renders `button[name]`). */
    button(name: string): Locator { return this.modal.locator(`button[name='${name}']`); }

    /** Click and wait for the dialog to go away (Signum's `ClickCloseAsync`). */
    async click(name: string): Promise<void> {
        await this.button(name).click();
        await waitNotPresent(this.modal);
    }

    clickCloseCapture(button: MessageModalButton): Promise<Locator> {
        return captureModal(this.modal.page(), () => this.click(button));
    }

    async waitNotVisible(): Promise<void> {
        await this.modal.waitFor({ state: "hidden" });
    }

    static async is(modal: Locator): Promise<boolean> {
        return await isPresent(modal.locator(".message-modal"));
    }
}

export async function getMessageModal(page: Page): Promise<MessageModalProxy | null> {
    const element = page.locator(".message-modal");
    if (await element.count() == 0)
        return null;
    return new MessageModalProxy(element.locator(".."));
}

export async function closeMessageModal(page: Page, button: MessageModalButton): Promise<void> {
    const message = await waitForMessageModal(page);
    if (message != null)
        await message.click(button);
}

export async function waitForMessageModal(page: Page, timeoutMs = 5000): Promise<MessageModalProxy | null> {
    const element = page.locator(".message-modal");
    try {
        await element.waitFor({ state: "visible", timeout: timeoutMs });
        return new MessageModalProxy(element.locator(".."));
    } catch {
        return null;
    }
}

/** "Which type do you want to create?" (`SelectorModal.tsx`). */
export class SelectorModalProxy extends ModalProxy {

    /** Pick an option: a type or a lite by the button's `name` (clean name / lite key), a string by its
     *  `name` or its visible text. */
    async select(value: SelectorValue): Promise<void> {
        await this.option(value).click();
        await waitNotPresent(this.modal);
    }

    async selectByIndex(index: number): Promise<void> {
        await this.modal.locator("button[name]").nth(index).click();
        await waitNotPresent(this.modal);
    }

    selectAndCapture(value: SelectorValue): Promise<Locator> {
        return captureModal(this.modal.page(), () => this.option(value).click());
    }

    selectByIndexAndCapture(index: number): Promise<Locator> {
        return captureModal(this.modal.page(), () => this.modal.locator("button[name]").nth(index).click());
    }

    async buttonNames(): Promise<string[]> {
        return await this.modal.locator("button[name]").evaluateAll(els => els.map(e => e.getAttribute("name") ?? ""));
    }

    /** Used before choosing a type, since the modal only appears when the line is polymorphic. */
    static async is(modal: Locator): Promise<boolean> {
        return await isPresent(modal.locator(".sf-selector-modal"))
            || await isPresent(modal.filter({ has: modal.page().locator(".sf-selector-modal") }));
    }

    private option(value: SelectorValue): Locator {
        if (value instanceof Lite)
            return this.modal.locator(`button[name='${value.key()}']`);
        if (typeof value != "string")
            return this.modal.locator(`button[name='${cleanNameOf(value)}']`);
        return this.modal.locator(`button[name='${value}'], button:has-text('${value}'), a:has-text('${value}')`).first();
    }
}

export type SelectorValue = string | Lite<Entity> | Type<BaseEntity>;

/** The exception dialog. */
export class ErrorModalProxy extends ModalProxy {

    get errorText(): Locator { return this.modal.locator(".error-modal, .modal-body").first(); }

    getButton(): Locator { return this.modal.locator(".sf-ok-button"); }

    async clickOk(): Promise<void> {
        await this.getButton().click();
    }

    async clickOkAndWaitClose(): Promise<void> {
        await this.getButton().click();
        await this.waitNotVisible();
    }

    async throwErrorModal(): Promise<never> {
        if (!await this.header.isVisible() || !await this.header.evaluate(el => el.classList.contains("dialog-header-error")))
            throw new Error("The modal is not an error!");

        throw new ErrorModalException((await this.titleText()).trim(), (await this.bodyText()).trim());
    }

    async waitNotVisible(): Promise<void> {
        await this.modal.waitFor({ state: "hidden" });
    }

    static async is(modal: Locator): Promise<boolean> {
        return await isPresent(modal.locator(".error-modal"));
    }
}

export class ErrorModalException extends Error {
    constructor(readonly title: string, readonly body: string) {
        super(title + "\n\n" + body);
    }
}

export async function getErrorModal(page: Page): Promise<ErrorModalProxy | null> {
    const element = page.locator(".error-modal");
    if (await element.count() == 0)
        return null;
    return new ErrorModalProxy(element.locator(".."));
}
