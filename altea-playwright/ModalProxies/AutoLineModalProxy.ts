import type { Locator } from "playwright";
import type { Quoted } from "quote-transformer/quoted";
import { PropertyRoute } from "@altea/altea/data/propertyRoute";
import type { BaseEntity, Type } from "@altea/altea/data/entity";
import { BaseLineProxy } from "../LineProxies/BaseLineProxy";
import { ModalProxy } from "./ModalProxy";

// Port of Signum.Playwright's ModalProxies/AutoLineModalProxy.cs (AutoLineModal.tsx).
export class AutoLineModalProxy extends ModalProxy {

    constructor(element: Locator, readonly route: PropertyRoute) {
        super(element);
    }

    async getAutoLine(): Promise<BaseLineProxy> {
        const formGroup = await this.getLocator();
        return BaseLineProxy.autoLine(formGroup, this.route);
    }

    async getLocator(): Promise<Locator> {
        const formGroup = this.modal.locator("div.modal-body div.form-group");
        await formGroup.waitFor({ state: "visible" });
        return formGroup;
    }

    async setValueOk(value: unknown): Promise<void> {
        await this.setValue(value);
        await this.okWaitClosed();
    }

    async setValue(value: unknown): Promise<void> {
        await (await this.getAutoLine()).setValueUntyped(value);
    }
}

export function asAutoLineModal(element: Locator, route: PropertyRoute): AutoLineModalProxy {
    return new AutoLineModalProxy(element, route);
}

export function asValueLineModal<T extends BaseEntity, V>(element: Locator, type: Type<T>, property: Quoted<(t: T) => V>): AutoLineModalProxy {
    return new AutoLineModalProxy(element, PropertyRoute.root(type).addLambda(property as never));
}
