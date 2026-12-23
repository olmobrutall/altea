import type { Lite } from "@altea/altea/data/lite";
import { PermissionLogic } from "@altea/altea/server/permissionLogic";
import type { HelpOmniboxResult, OmniboxResult } from "@altea/altea-omnibox/data/OmniboxResults";
import { OmniboxMessage } from "@altea/altea-omnibox/data/OmniboxMessages";
import {
    helpResult,
    type OmniboxContext, type OmniboxResultGenerator, type OmniboxToken,
} from "@altea/altea-omnibox/server/OmniboxParser";
import { cleanCommas, contains } from "@altea/altea-omnibox/server/OmniboxUtils";
import { ChartPermission } from "../data/ChartPermissions";
import type { UserChartEntity } from "../data/UserChart";
import { UserChartOmniboxResultTypeName, type UserChartOmniboxResult } from "../data/ChartOmnibox";

// Port of Signum.Chart's UserChartOmniboxResultGenerator.cs — a quoted string ('sales by month') offers
// the saved charts whose name contains it.
//
// The autocomplete is passed in by the module (Signum's `UserChartLogic.Autocomplete`), which owns the
// cache and the visibility filter.
export class UserChartOmniboxResultGenerator implements OmniboxResultGenerator {

    autoCompleteLimit = 5;

    constructor(public autoComplete: (subString: string, limit: number) => Promise<Lite<UserChartEntity>[]>) { }

    async getResults(_rawQuery: string, tokens: OmniboxToken[], tokenPattern: string, _ctx: OmniboxContext): Promise<OmniboxResult[]> {
        if (tokenPattern !== "S" || !await PermissionLogic.isAuthorized(ChartPermission.ViewCharting))
            return [];

        const ident = cleanCommas(tokens[0].value);

        const result: UserChartOmniboxResult[] = [];
        for (const uc of await this.autoComplete(ident, this.autoCompleteLimit)) {
            const match = contains(uc, uc.toString() ?? "", ident);
            if (match == undefined)
                continue; // found by id — there is no text match to draw

            result.push({
                resultTypeName: UserChartOmniboxResultTypeName,
                distance: match.match.distance,
                toStr: ident,
                toStrMatch: match.match,
                userChart: uc,
            });
        }
        return result;
    }

    getHelp(_ctx: OmniboxContext): HelpOmniboxResult[] {
        return [helpResult(`'${OmniboxMessage.Omnibox_UserChart.niceToString()}'`, UserChartOmniboxResultTypeName)];
    }
}
