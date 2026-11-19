import type { Locator } from "playwright";
import type { BaseEntity, Entity, Type } from "@altea/altea/data/entity";
import type { QueryName } from "@altea/altea/data/dynamicQuery/queryUtils";
import type { ConstructSymbol, DeleteSymbol, ExecuteSymbol, From, FromMany } from "@altea/altea/data/operations";
import { captureOnClick, scope, type Scope } from "../PlaywrightExtensions";
import { closeMessageModal } from "../ModalProxies/ModalProxy";
import type { OperationOf } from "../Frames/EntityButtonContainer";
import type { FrameModalProxy } from "../Frames/FrameModalProxy"; // lazily imported below (cycle)
import type { SearchModalProxy } from "./SearchModalProxy"; // lazily imported below (cycle)

// Port of Signum.Playwright's Search/ContextMenuProxy.cs — the menu a right-click on a result row opens
// (SearchControlLoaded.tsx): quick links by `data-key`, contextual operations by `data-operation`.
export class ContextMenuProxy<T extends BaseEntity> {

    constructor(readonly element: Locator) { }

    quickLink(key: string): Locator {
        return this.element.locator(`a[data-key='${key}']`);
    }

    quickLinkClickSearch<E extends BaseEntity>(key: string, queryName: Type<E> & QueryName): Scope<SearchModalProxy<E>> {
        return scope((async () => {
            const a = this.quickLink(key);
            await a.waitFor({ state: "visible" });
            const popup = await captureOnClick(a);
            const { SearchModalProxy } = await import("./SearchModalProxy");
            return await SearchModalProxy.create<E>(popup, queryName);
        })());
    }

    async execute(operation: ExecuteSymbol<T & Entity>, options?: { consumeConfirmation?: boolean; scrollTo?: boolean }): Promise<void> {
        const op = this.operationLocator(operation);
        if (options?.scrollTo)
            await op.scrollIntoViewIfNeeded();

        await op.click();

        if (options?.consumeConfirmation)
            await closeMessageModal(this.element.page(), "yes");
    }

    constructFrom<R extends Entity>(operation: ConstructSymbol<R, From<T & Entity>>, type: Type<R>,
        options?: { scrollTo?: boolean }): Scope<FrameModalProxy<R>> {
        return this.captureFrameModal(operation, type, options);
    }

    constructFromMany<R extends Entity>(operation: ConstructSymbol<R, FromMany<T & Entity>>, type: Type<R>,
        options?: { scrollTo?: boolean }): Scope<FrameModalProxy<R>> {
        return this.captureFrameModal(operation, type, options);
    }

    private captureFrameModal<R extends Entity>(operation: OperationOf<T>, type: Type<R>, options?: { scrollTo?: boolean }): Scope<FrameModalProxy<R>> {
        return scope((async () => {
            const modal = await this.operationClickCapture(operation, options?.scrollTo);
            const { FrameModalProxy } = await import("../Frames/FrameModalProxy");
            return await FrameModalProxy.create<R>(modal, type);
        })());
    }

    async delete(operation: DeleteSymbol<T & Entity>, options?: { consumeConfirmation?: boolean; scrollTo?: boolean }): Promise<void> {
        const op = this.operationLocator(operation);
        if (options?.scrollTo)
            await op.scrollIntoViewIfNeeded();

        await op.click();

        if (options?.consumeConfirmation !== false)
            await closeMessageModal(this.element.page(), "yes");
    }

    operationLocator(operation: OperationOf<T>): Locator {
        return this.element.locator(`a[data-operation='${operation.key}']`);
    }

    async operationIsDisabled(operation: OperationOf<T>): Promise<boolean> {
        const op = this.operationLocator(operation);
        await op.waitFor({ state: "visible" });
        return await op.getAttribute("aria-disabled") === "true";
    }

    async operationClickCapture(operation: OperationOf<T>, scrollTo = false): Promise<Locator> {
        const op = this.operationLocator(operation);
        if (scrollTo)
            await op.scrollIntoViewIfNeeded();
        return await captureOnClick(op);
    }
}
