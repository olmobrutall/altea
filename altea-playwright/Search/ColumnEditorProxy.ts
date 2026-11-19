import type { Locator } from "playwright";
import { QueryTokenBuilderProxy } from "./QueryTokenBuilderProxy";

// Port of Signum.Playwright's Search/ColumnEditorProxy.cs (ColumnEditor.tsx).
export class ColumnEditorProxy {

    constructor(readonly element: Locator) { }

    async close(): Promise<void> {
        await this.element.locator("button.btn-close").click();
    }

    get queryToken(): QueryTokenBuilderProxy { return new QueryTokenBuilderProxy(this.element.locator(".sf-query-token-builder").first()); }

    /** The display name; rendered only once the editor is expanded ("show more"). */
    get name(): Locator { return this.element.locator("input.form-control"); }
}
