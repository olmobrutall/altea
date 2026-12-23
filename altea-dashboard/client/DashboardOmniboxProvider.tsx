import * as React from "react";
import { OmniboxProvider } from "@altea/altea-omnibox/client/OmniboxProvider";
import { DashboardOmniboxResultTypeName, type DashboardOmniboxResult } from "../data/DashboardOmnibox";
import { DashboardClient } from "./DashboardClient";

// Port of Signum.Dashboard's DashboardOmniboxProvider.tsx — renders the 'dashboard' suggestion and opens
// the dashboard page.
//
// altea divergence: the result SHAPE comes from the DATA layer rather than being re-declared by hand here.
export default class DashboardOmniboxProvider extends OmniboxProvider<DashboardOmniboxResult> {

    getProviderName(): string {
        return DashboardOmniboxResultTypeName;
    }

    icon(): React.ReactElement {
        return this.coloredIcon("gauge", "darkslateblue");
    }

    renderItem(result: DashboardOmniboxResult): React.ReactNode[] {

        const array: React.ReactNode[] = [];

        array.push(this.icon());

        this.renderMatch(result.toStrMatch, array);

        return array;
    }

    navigateTo(result: DashboardOmniboxResult): Promise<string> | undefined {

        if (result.dashboard == undefined)
            return undefined;

        return Promise.resolve(DashboardClient.dashboardUrl(result.dashboard));
    }

    toString(result: DashboardOmniboxResult): string {
        return `"${result.toStrMatch.text}"`;
    }
}
