import * as React from "react";
import { OmniboxMessage } from "@altea/altea-omnibox/data/OmniboxMessages";
import { OmniboxProvider } from "@altea/altea-omnibox/client/OmniboxProvider";
import { ChartOmniboxResultTypeName, type ChartOmniboxResult } from "../data/ChartOmnibox";
import { ChartClient } from "./ChartClient";

// Port of Signum.Chart's ChartOmniboxProvider.tsx — renders "Chart" / "Chart <Query>" and opens the chart
// builder over the query.
//
// altea divergence: the result SHAPE comes from the DATA layer rather than being re-declared by hand here.
export default class ChartOmniboxProvider extends OmniboxProvider<ChartOmniboxResult> {

    getProviderName(): string {
        return ChartOmniboxResultTypeName;
    }

    icon(): React.ReactElement {
        return this.coloredIcon("chart-bar", "violet");
    }

    renderItem(result: ChartOmniboxResult): React.ReactNode[] {

        const array: React.ReactNode[] = [];

        array.push(this.icon());

        this.renderMatch(result.keywordMatch, array);
        array.push(" ");

        if (result.queryNameMatch != undefined)
            this.renderMatch(result.queryNameMatch, array);
        else
            array.push(this.coloredSpan(OmniboxMessage.Omnibox_Query.niceToString() + "...", "lightgray"));

        return array;
    }

    navigateTo(result: ChartOmniboxResult): Promise<string> | undefined {

        if (result.queryNameMatch == undefined || result.queryName == undefined)
            return undefined;

        const path = ChartClient.Encoder.chartPath({ queryName: result.queryName, orderOptions: [], filterOptions: [] });

        return Promise.resolve(path);
    }

    toString(result: ChartOmniboxResult): string {
        if (result.queryNameMatch == undefined)
            return result.keywordMatch.text;

        return `${result.keywordMatch.text} ${result.queryNameMatch.text}`;
    }
}
