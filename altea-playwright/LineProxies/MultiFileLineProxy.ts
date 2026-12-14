import type { Locator } from "playwright";
import { BaseLineProxy } from "./BaseLineProxy";

// Port of Signum.Playwright's LineProxies/MultiFileLineProxy.cs (@altea/altea-files' MultiFileLine). Like
// FileLineProxy it is not an auto-line rule; reach it with `lc.multiFile(a => a.attachments)`.
export class MultiFileLineProxy extends BaseLineProxy {

    /** One row per file. The last row holds the uploader (or "Add more files") and has no td.item-group. */
    get rows(): Locator { return this.element.locator("table.sf-multi-value > tbody > tr:has(> td.item-group)"); }

    row(index: number): Locator { return this.rows.nth(index); }

    get fileInput(): Locator { return this.element.locator("input[type=file]"); }

    /** Replaces the uploader once there is a file, unless forceShowUploader is set. */
    get addMoreFilesButton(): Locator { return this.element.locator("table.sf-multi-value button.sf-create"); }

    async count(): Promise<number> { return await this.rows.count(); }

    async fileNames(): Promise<string[]> {
        return (await this.rows.locator(".file-control").allInnerTexts()).map(t => t.trim());
    }

    override async getValueUntyped(): Promise<unknown> { return await this.fileNames(); }

    override async setValueUntyped(value: unknown): Promise<void> {
        if (typeof value == "string")
            await this.addFiles(value);
        else if (Array.isArray(value))
            await this.addFiles(...value.map(String));
        else
            throw new Error("MultiFileLineProxy expects a file path or an array of file paths.");
    }

    /** Neither the uploader nor "Add more files" is rendered while the line is read-only. */
    override async isReadonly(): Promise<boolean> {
        await this.element.locator("table.sf-multi-value").waitFor({ state: "attached" });
        return await this.fileInput.or(this.addMoreFilesButton).count() === 0;
    }

    /**
     * Adds the files to the ones already there, and waits until each has its row: a file is read (or
     * uploaded) before it reaches the entity, so returning earlier would let the caller save without it.
     */
    async addFiles(...paths: string[]): Promise<void> {
        if (paths.length == 0)
            return;

        const before = await this.count();

        if (before > 0 && await this.fileInput.count() === 0)
            await this.addMoreFilesButton.click();

        await this.fileInput.waitFor({ state: "attached" });
        await this.fileInput.setInputFiles(paths);
        await this.row(before + paths.length - 1).waitFor({ state: "attached" });
    }

    async remove(index: number): Promise<void> {
        const before = await this.count();

        await this.row(index).locator(".sf-line-button.sf-remove").click();
        await this.row(before - 1).waitFor({ state: "detached" });
    }
}
