import type { Locator } from "playwright";
import { BaseLineProxy } from "./BaseLineProxy";

// Port of Signum.Playwright's LineProxies/HtmlLineProxy.cs (HtmlEditorLine.tsx) — the contenteditable of
// the Lexical editor. No auto-line rule: an HTML member is a plain string, the view picks this line.
export class HtmlEditorLineProxy extends BaseLineProxy {

    protected get inputLocator(): Locator { return this.element.locator(".sf-html-editor .public-DraftEditor-content"); }

    override async setValueUntyped(value: unknown): Promise<void> {
        await this.setHtml(value == null ? null : String(value));
    }

    override async getValueUntyped(): Promise<unknown> {
        return await this.getHtml();
    }

    override async isReadonly(): Promise<boolean> {
        return !await this.inputLocator.first().evaluate(el => (el as HTMLElement).contentEditable === "true");
    }

    /** Typed through the keyboard so Lexical updates its own state; the blur is what saves the binding. */
    async setHtml(html: string | null): Promise<void> {
        const editor = this.inputLocator.first();
        await editor.click();
        await editor.page().keyboard.press("Control+a");
        if (html != null && html !== "")
            await editor.pressSequentially(html);
        else
            await editor.page().keyboard.press("Delete");
        await editor.evaluate(el => (el as HTMLElement).blur());
    }

    async getHtml(): Promise<string | null> {
        return await this.inputLocator.first().innerHTML();
    }

    async getText(): Promise<string | null> {
        return await this.inputLocator.first().textContent();
    }

    async insertText(text: string): Promise<void> {
        await this.inputLocator.first().pressSequentially(text);
    }
}
