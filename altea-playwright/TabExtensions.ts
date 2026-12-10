import type { Locator } from "playwright";
import { waitVisible } from "./PlaywrightExtensions";

// Port of Signum.Playwright's TabExtensions.cs: the tabs of a react-bootstrap Tabs / Tab.Container, found by
// the eventKey react-bootstrap writes on each nav item — unlike the title, it does not depend on the culture.

/** The header of a tab inside `container`, selected or not. */
export function tab(container: Locator, eventKey: string): Locator {
    return container.locator(`.nav-tabs .nav-link[data-rr-ui-event-key='${eventKey}']`);
}

/** The header of a tab only while it is the selected one, so waiting for it waits for the tab to open. */
export function selectedTab(container: Locator, eventKey: string): Locator {
    return container.locator(`.nav-tabs .nav-link[data-rr-ui-event-key='${eventKey}'][aria-selected='true']`);
}

/** The pane of the selected tab. The other panes stay mounted, so look for anything they share in here. */
export function activeTabPane(container: Locator): Locator {
    return container.locator(".tab-pane.active");
}

/** Clicks the header of a tab, waits for it to be selected, and returns its pane. */
export async function selectTab(container: Locator, eventKey: string, timeout?: number): Promise<Locator> {
    await tab(container, eventKey).click();
    await waitVisible(selectedTab(container, eventKey), { timeout });
    return activeTabPane(container);
}
