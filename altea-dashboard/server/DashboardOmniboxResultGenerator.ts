import type { Lite } from "@altea/altea/data/lite";
import { PermissionLogic } from "@altea/altea/server/permissionLogic";
import type { HelpOmniboxResult, OmniboxResult } from "@altea/altea-omnibox/data/OmniboxResults";
import { OmniboxMessage } from "@altea/altea-omnibox/data/OmniboxMessages";
import {
    helpResult,
    type OmniboxContext, type OmniboxResultGenerator, type OmniboxToken,
} from "@altea/altea-omnibox/server/OmniboxParser";
import { cleanCommas, contains } from "@altea/altea-omnibox/server/OmniboxUtils";
import { DashboardPermission, type DashboardEntity } from "../data/Dashboard";
import { DashboardOmniboxResultTypeName, type DashboardOmniboxResult } from "../data/DashboardOmnibox";

// Port of Signum.Dashboard's DashboardOmniboxResultGenerator.cs — a quoted string ('sales') offers the
// dashboards whose name contains it.
//
// The autocomplete is passed in by the module (Signum's `DashboardLogic.Autocomplete`), which owns the
// cache and the visibility filter.
export class DashboardOmniboxResultGenerator implements OmniboxResultGenerator {

    autoCompleteLimit = 5;

    constructor(public autoComplete: (subString: string, limit: number) => Promise<Lite<DashboardEntity>[]>) { }

    async getResults(_rawQuery: string, tokens: OmniboxToken[], tokenPattern: string, _ctx: OmniboxContext): Promise<OmniboxResult[]> {
        if (tokenPattern !== "S" || !await PermissionLogic.isAuthorized(DashboardPermission.ViewDashboard))
            return [];

        const ident = cleanCommas(tokens[0].value);

        const result: DashboardOmniboxResult[] = [];
        for (const d of await this.autoComplete(ident, this.autoCompleteLimit)) {
            const match = contains(d, d.toString() ?? "", ident);
            if (match == undefined)
                continue; // found by id — there is no text match to draw

            result.push({
                resultTypeName: DashboardOmniboxResultTypeName,
                distance: match.match.distance,
                toStr: ident,
                toStrMatch: match.match,
                dashboard: d,
            });
        }
        return result;
    }

    getHelp(_ctx: OmniboxContext): HelpOmniboxResult[] {
        return [helpResult(`'${OmniboxMessage.Omnibox_Dashboard.niceToString()}'`, DashboardOmniboxResultTypeName)];
    }
}
