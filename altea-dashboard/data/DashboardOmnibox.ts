import type { Lite } from "@altea/altea/data/lite";
import type { OmniboxMatch, OmniboxResult } from "@altea/altea-omnibox/data/OmniboxResults";
import type { DashboardEntity } from "./Dashboard";

// Signum's DashboardOmniboxResult — the omnibox suggestion for a dashboard, typed as 'its name'.
// Declared once, in the isomorphic DATA layer, so the server generator and the client provider cannot
// drift (Signum declares it twice: a C# class and a hand-written TS interface).
export interface DashboardOmniboxResult extends OmniboxResult {
    toStr: string;
    toStrMatch: OmniboxMatch;
    dashboard: Lite<DashboardEntity>;
}

export const DashboardOmniboxResultTypeName = "DashboardOmniboxResult";
