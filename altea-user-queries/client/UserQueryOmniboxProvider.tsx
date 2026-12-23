import * as React from "react";
import { Navigator } from "@altea/altea/client/Navigator";
import { OmniboxProvider } from "@altea/altea-omnibox/client/OmniboxProvider";
import { UserQueryOmniboxResultTypeName, type UserQueryOmniboxResult } from "../data/UserQueryOmnibox";
import { UserQueryClient } from "./UserQueryClient";

// Port of Signum.UserQueries' UserQueryOmniboxProvider.tsx — renders the 'saved query' suggestion and
// opens it in the search page.
//
// altea divergences:
//  - The result SHAPE comes from the DATA layer rather than being re-declared by hand here.
//  - Navigation goes through `UserQueryClient.getUserQueryUrl`, the one place that knows a manual-refresh
//    query opens on its own page instead of the search page.
export default class UserQueryOmniboxProvider extends OmniboxProvider<UserQueryOmniboxResult> {

    getProviderName(): string {
        return UserQueryOmniboxResultTypeName;
    }

    icon(): React.ReactElement {
        return this.coloredIcon("rectangle-list", "dodgerblue");
    }

    renderItem(result: UserQueryOmniboxResult): React.ReactNode[] {

        const array: React.ReactNode[] = [];

        array.push(this.icon());

        this.renderMatch(result.toStrMatch, array);

        return array;
    }

    navigateTo(result: UserQueryOmniboxResult): Promise<string> | undefined {

        if (result.userQuery == undefined)
            return undefined;

        return Navigator.API.fetch(result.userQuery)
            .then(uq => UserQueryClient.getUserQueryUrl(uq));
    }

    toString(result: UserQueryOmniboxResult): string {
        return `"${result.toStrMatch.text}"`;
    }
}
