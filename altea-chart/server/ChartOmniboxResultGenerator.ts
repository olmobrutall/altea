import { getKey } from "@altea/altea/data/dynamicQuery/queryUtils";
import { PermissionLogic } from "@altea/altea/server/permissionLogic";
import type { HelpOmniboxResult, OmniboxResult } from "@altea/altea-omnibox/data/OmniboxResults";
import { OmniboxMessage } from "@altea/altea-omnibox/data/OmniboxMessages";
import {
    OmniboxParser, helpResult,
    type OmniboxContext, type OmniboxResultGenerator, type OmniboxToken,
} from "@altea/altea-omnibox/server/OmniboxParser";
import { contains, isPascalCasePattern, matches } from "@altea/altea-omnibox/server/OmniboxUtils";
import { allowedQueryFilter } from "@altea/altea-omnibox/server/OmniboxAuth";
import { ChartMessage } from "../data/ChartMessage";
import { ChartPermission } from "../data/ChartPermissions";
import { ChartOmniboxResultTypeName, type ChartOmniboxResult } from "../data/ChartOmnibox";

// Port of Signum.Chart's ChartOmniboxResultGenerator.cs — "Chart" alone is an unfinished suggestion,
// "Chart Order" opens the chart builder over a query.
//
// altea divergences (the ones every altea omnibox generator makes — see MapOmniboxResultGenerator):
//  - `QueryLogic.Queries.QueryAllowed(q, fullScreen: true)` becomes altea-omnibox's `allowedQueryFilter`,
//    which is async and therefore pre-resolved to a Set.
//  - `queryName` travels as the query KEY, which is what the client's chart path wants.

// `^I` = the "Chart" keyword alone; `^II` = the keyword plus a query name.
const REGEX = /^II?$/;

export class ChartOmniboxResultGenerator implements OmniboxResultGenerator {

    niceName: () => string = () => ChartMessage.ChartToken.niceToString();

    async getResults(_rawQuery: string, tokens: OmniboxToken[], tokenPattern: string, _ctx: OmniboxContext): Promise<OmniboxResult[]> {
        if (!REGEX.test(tokenPattern))
            return [];

        if (!await PermissionLogic.isAuthorized(ChartPermission.ViewCharting))
            return [];

        const niceName = this.niceName();
        const keyMatch = contains(niceName, niceName, tokens[0].value);

        if (keyMatch == undefined)
            return [];

        if (tokens.length === 1) {
            const keywordOnly: ChartOmniboxResult = {
                resultTypeName: ChartOmniboxResultTypeName,
                distance: keyMatch.match.distance,
                keywordMatch: keyMatch.match,
            };
            return [keywordOnly];
        }

        const pattern = tokens[1].value;
        const isPascalCase = isPascalCasePattern(pattern);

        const queries = OmniboxParser.manager.getQueries();
        const isAllowed = await allowedQueryFilter([...queries.values()]);

        return [...matches(queries, isAllowed, pattern, isPascalCase, qn => getKey(qn))]
            .sort((a, b) => a.match.distance - b.match.distance)
            .map((m): ChartOmniboxResult => ({
                resultTypeName: ChartOmniboxResultTypeName,
                distance: keyMatch.match.distance + m.match.distance,
                keywordMatch: keyMatch.match,
                queryName: getKey(m.value),
                queryNameMatch: m.match,
            }));
    }

    getHelp(_ctx: OmniboxContext): HelpOmniboxResult[] {
        return [helpResult(
            `${ChartMessage.ChartToken.niceToString()} ${OmniboxMessage.Omnibox_Query.niceToString()}`,
            ChartOmniboxResultTypeName)];
    }
}
