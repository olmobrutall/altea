import type { Locator, Page } from "playwright";
import type { BaseEntity, Entity, Type } from "@altea/altea/data/entity";
import type { Lite } from "@altea/altea/data/lite";
import { PropertyRoute } from "@altea/altea/data/propertyRoute";
import type { QueryName } from "@altea/altea/data/dynamicQuery/queryUtils";
import { scope, waitFor, waitNotVisible, waitVisible, type Scope } from "../PlaywrightExtensions";
import { queryKeyOf } from "../tokens";
import { EntityLineProxy } from "../LineProxies/EntityLineProxy";
import { SearchPageProxy } from "../Search/SearchPageProxy";

// Port of Signum.Playwright's Toolbar/ToolbarSidebarProxy.cs (ToolbarRenderer.tsx).
export class ToolbarSidebarProxy {

    constructor(readonly page: Page) { }

    private get sidebarInner(): Locator { return this.page.locator(".sidebar .sidebar-inner"); }

    menuItemDisplayName(displayName: string): MenuItemProxy {
        return new MenuItemProxy(this.sidebarInner.locator(`.nav-link:has(.nav-item-text:text-is('${displayName}'))`));
    }

    async openMenu(displayName: string): Promise<void> {
        const subMenu = this.sidebarInner.locator(`li:has(.nav-link:has(.nav-item-text:text-is('${displayName}'))) .nav-item-sub-menu`).first();
        if (!await subMenu.isVisible())
            await this.menuItemDisplayName(displayName).click();
    }

    menuItem(entityLite: Lite<Entity>): MenuItemProxy {
        return new MenuItemProxy(this.sidebarInner.locator(`.nav-link[data-toolbar-content='${entityLite.key()}']`));
    }

    menuItemForQuery(queryName: QueryName): MenuItemProxy {
        return new MenuItemProxy(this.sidebarInner.locator(`.nav-link[data-toolbar-content='${queryKeyOf(queryName)}']`));
    }

    entitySelector<E extends Entity>(entityType: Type<E>, selectorIndex = 0): EntityLineProxy<Lite<E>> {
        return new EntityLineProxy<Lite<E>>(this.sidebarInner.locator(".form-group:has(.sf-entity-line)").nth(selectorIndex), PropertyRoute.root(entityType));
    }

    selectEntity<E extends Entity>(entity: Lite<E>, selectorIndex = 0): Promise<void> {
        return this.entitySelector<E>(entity.entityType as Type<E>, selectorIndex).setValue(entity as never);
    }

    switcher(switcherIndex = 0): ToolbarSwitcherProxy {
        return new ToolbarSwitcherProxy(this.sidebarInner.locator("[data-toolbar-content] .dropdown-toggle").nth(switcherIndex), this.page);
    }

    async ensureSidebarWide(): Promise<void> {
        if (!await this.sidebarInner.isVisible())
            await this.page.locator(".main-sidebar-button").click();

        await waitVisible(this.sidebarInner);
    }

    async selectSwitcherOption(optionLabel: string): Promise<void> {
        await this.ensureSidebarWide();
        await this.switcher(0).select(optionLabel);
    }
}

export class MenuItemProxy {

    constructor(readonly locator: Locator) { }

    async click(): Promise<void> { await this.locator.click(); }

    clickAsSearchPage<T extends BaseEntity>(queryName: Type<T> & QueryName): Scope<SearchPageProxy<T>> {
        return scope((async () => {
            await this.locator.click();
            return await SearchPageProxy.create<T>(this.locator.page(), queryName);
        })());
    }

    async getCounter(): Promise<number> {
        const n = parseInt(await this.locator.locator(".sf-toolbar-count").textContent() ?? "", 10);
        return isNaN(n) ? 0 : n;
    }

    async waitCounter(expected: number | null): Promise<void> {
        const badge = this.locator.locator(".sf-toolbar-count");
        if (expected == null) {
            await waitNotVisible(badge);
            return;
        }

        await waitVisible(badge);
        await waitFor(async () => (await badge.textContent())?.trim() === String(expected), `the toolbar counter to be ${expected}`);
    }
}

export class ToolbarSwitcherProxy {

    constructor(private readonly toggle: Locator, private readonly page: Page) { }

    async select(displayName: string): Promise<void> {
        await this.toggle.click();
        const option = this.page.locator(`.menu-right-of-caret .switcher-item[aria-label='${displayName}']`);
        await option.waitFor({ state: "visible" });
        await option.click();
    }
}
