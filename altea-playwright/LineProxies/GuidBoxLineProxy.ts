import type { Locator } from "playwright";
import { BaseLineProxy } from "./BaseLineProxy";

// Port of Signum.Playwright's LineProxies/GuidBoxLineProxy.cs (GuidLine in TextBoxLine.tsx). A Guid is a
// string here, so that is what the proxy reads and writes.
export class GuidBoxLineProxy extends BaseLineProxy {

    get inputLocator(): Locator { return this.element.locator("input[type=text]"); }

    override async getValueUntyped(): Promise<unknown> { return await this.getValue(); }
    override async setValueUntyped(value: unknown): Promise<void> { await this.setValue(value as string | null); }

    async setValue(value: string | null): Promise<void> {
        const input = this.inputLocator;
        await input.waitFor({ state: "visible" });
        await input.fill("");
        if (value != null)
            await input.fill(value);
    }

    async getValue(): Promise<string | null> {
        const input = this.inputLocator;
        await input.waitFor({ state: "attached" });
        const str = await input.inputValue();
        return str.trim() === "" ? null : str;
    }

    override async isReadonly(): Promise<boolean> {
        const input = this.inputLocator;
        await input.waitFor({ state: "attached" });
        return await input.evaluate(e =>
            e.classList.contains("readonly") || e.classList.contains("form-control-plaintext")
            || e.hasAttribute("readonly") || (e as HTMLInputElement).disabled);
    }
}

BaseLineProxy.registerAutoLine((element, route) => {
    const type = route.type;
    if (type == null || type.array || type.lite || type.isEnum || type.getFunction() != null || type.typeName !== "Guid")
        return null;
    return new GuidBoxLineProxy(element, route);
});
