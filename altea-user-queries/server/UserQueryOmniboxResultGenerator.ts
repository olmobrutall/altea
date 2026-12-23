import type { Lite } from "@altea/altea/data/lite";
import { PermissionLogic } from "@altea/altea/server/permissionLogic";
import type { HelpOmniboxResult, OmniboxResult } from "@altea/altea-omnibox/data/OmniboxResults";
import { OmniboxMessage } from "@altea/altea-omnibox/data/OmniboxMessages";
import {
    helpResult,
    type OmniboxContext, type OmniboxResultGenerator, type OmniboxToken,
} from "@altea/altea-omnibox/server/OmniboxParser";
import { cleanCommas, contains } from "@altea/altea-omnibox/server/OmniboxUtils";
import { UserQueryPermission, type UserQueryEntity } from "../data/UserQuery";
import { UserQueryOmniboxResultTypeName, type UserQueryOmniboxResult } from "../data/UserQueryOmnibox";

// Port of Signum.UserQueries' UserQueryOmniboxResultGenerator.cs — a quoted string ('sales by month')
// offers the saved queries whose name contains it.
//
// The autocomplete is passed in by the module (Signum's `UserQueryLogic.Autocomplete`), which owns the
// cache and the visibility filter.
export class UserQueryOmniboxResultGenerator implements OmniboxResultGenerator {

    autoCompleteLimit = 5;

    constructor(public autoComplete: (subString: string, limit: number) => Promise<Lite<UserQueryEntity>[]>) { }

    async getResults(_rawQuery: string, tokens: OmniboxToken[], tokenPattern: string, _ctx: OmniboxContext): Promise<OmniboxResult[]> {
        if (tokenPattern !== "S" || !await PermissionLogic.isAuthorized(UserQueryPermission.ViewUserQuery))
            return [];

        const ident = cleanCommas(tokens[0].value);

        const result: UserQueryOmniboxResult[] = [];
        for (const uq of await this.autoComplete(ident, this.autoCompleteLimit)) {
            const match = contains(uq, uq.toString() ?? "", ident);
            if (match == undefined)
                continue; // found by id — there is no text match to draw

            result.push({
                resultTypeName: UserQueryOmniboxResultTypeName,
                distance: match.match.distance,
                toStr: ident,
                toStrMatch: match.match,
                userQuery: uq,
            });
        }
        return result;
    }

    getHelp(_ctx: OmniboxContext): HelpOmniboxResult[] {
        return [helpResult(`'${OmniboxMessage.Omnibox_UserQuery.niceToString()}'`, UserQueryOmniboxResultTypeName)];
    }
}
