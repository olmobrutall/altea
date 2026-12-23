import type { Lite } from "@altea/altea/data/lite";
import type { OmniboxMatch, OmniboxResult } from "@altea/altea-omnibox/data/OmniboxResults";
import type { UserChartEntity } from "./UserChart";

// The two omnibox suggestions of the chart module. Declared once, in the isomorphic DATA layer, so the
// server generators and the client providers cannot drift (Signum declares each twice: a C# class and a
// hand-written TS interface).

// Signum's ChartOmniboxResult — "Chart" alone (an unfinished suggestion), or "Chart <Query>".
export interface ChartOmniboxResult extends OmniboxResult {
    keywordMatch: OmniboxMatch;
    /** The query KEY. Absent while only the keyword is typed. */
    queryName?: string;
    queryNameMatch?: OmniboxMatch;
}

export const ChartOmniboxResultTypeName = "ChartOmniboxResult";

// Signum's UserChartOmniboxResult — a saved chart, typed as 'its name'.
export interface UserChartOmniboxResult extends OmniboxResult {
    toStr: string;
    toStrMatch: OmniboxMatch;
    userChart: Lite<UserChartEntity>;
}

export const UserChartOmniboxResultTypeName = "UserChartOmniboxResult";
