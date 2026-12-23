import * as React from "react";
import { Navigator } from "@altea/altea/client/Navigator";
import { OmniboxProvider } from "@altea/altea-omnibox/client/OmniboxProvider";
import { UserChartOmniboxResultTypeName, type UserChartOmniboxResult } from "../../data/ChartOmnibox";
import { ChartClient } from "../ChartClient";
import { UserChartClient } from "./UserChartClient";

// Port of Signum.Chart's UserChartOmniboxProvider.tsx — renders the 'saved chart' suggestion and opens it
// in the chart page.
//
// altea divergence: the result SHAPE comes from the DATA layer rather than being re-declared by hand here.
export default class UserChartOmniboxProvider extends OmniboxProvider<UserChartOmniboxResult> {

    getProviderName(): string {
        return UserChartOmniboxResultTypeName;
    }

    icon(): React.ReactElement {
        return this.coloredIcon("chart-bar", "darkviolet");
    }

    renderItem(result: UserChartOmniboxResult): React.ReactNode[] {

        const array: React.ReactNode[] = [];

        array.push(this.icon());

        this.renderMatch(result.toStrMatch, array);

        return array;
    }

    navigateTo(result: UserChartOmniboxResult): Promise<string> | undefined {

        if (result.userChart == undefined)
            return undefined;

        return Navigator.API.fetch(result.userChart)
            .then(a => UserChartClient.Converter.toChartRequest(a, undefined))
            .then(cr => ChartClient.Encoder.chartPathPromise(cr, result.userChart));
    }

    toString(result: UserChartOmniboxResult): string {
        return `"${result.toStrMatch.text}"`;
    }
}
