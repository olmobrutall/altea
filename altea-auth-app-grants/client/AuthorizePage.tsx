import * as React from "react";
import * as AppContext from "@altea/altea/client/AppContext";
import { QueryString } from "@altea/altea/client/QueryString";
import { AuthClient } from "@altea/altea-auth/client/AuthClient";
import { AppGrantsMessage } from "../data/AppGrants";

// Port of Signum.Authorization.AppGrants' AuthorizePage.tsx — see port/AppGrants.md.
//
// The consent page of the OAuth authorization endpoint (/api/connect/authorize redirects here with the App's
// request). It is reached before signing in, so the form, which needs Navigator, is loaded only for a user.

const ConsentForm = React.lazy(() => import("./ConsentForm"));

export default function AuthorizePage(): React.JSX.Element {
    const query = React.useMemo(() => QueryString.parse(window.location.search), []);
    const user = AuthClient.currentUser();

    React.useEffect(() => {
        if (user == null)
            AppContext.navigate("/auth/login?back=" + encodeURIComponent(window.location.pathname + window.location.search));
    }, []);

    const title = <h2 className="mb-4">{AppGrantsMessage._0RequestsAccess.niceToString("…")}</h2>;

    if (user == null)
        return <div className="container mt-4">{title}</div>;

    return (
        <React.Suspense fallback={<div className="container mt-4">{title}</div>}>
            <ConsentForm query={query} submit={(decision, grantId) => submit(query, decision, grantId)} />
        </React.Suspense>
    );
}

/** Posts the decision as a form, a full page navigation, so the browser follows the redirect back to the App. */
function submit(query: Record<string, string>, decision: "allow" | "deny", grantId?: number | string): void {
    const form = document.createElement("form");
    form.method = "POST";
    form.action = AppContext.toAbsoluteUrl("/api/connect/authorize");

    const add = (name: string, value: string): void => {
        const input = document.createElement("input");
        input.type = "hidden";
        input.name = name;
        input.value = value;
        form.appendChild(input);
    };

    for (const [name, value] of Object.entries(query))
        add(name, value);
    add("decision", decision);
    if (grantId != null)
        add("grant", String(grantId));
    add("altea_token", AuthClient.getAuthToken() ?? "");

    document.body.appendChild(form);
    form.submit();
}
