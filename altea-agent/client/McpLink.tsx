import * as React from "react";
import * as AppContext from "@altea/altea/client/AppContext";
import { LinkButton } from "@altea/altea/client/Basics/LinkButton";
import CopyButton from "@altea/altea/client/Components/CopyButton";
import MessageModal from "@altea/altea/client/Modals/MessageModal";
import { McpMessage } from "../data/Mcp";

// A navbar link to the application's MCP server (AgentMcpServer): its address, to paste into an MCP client (Claude,
// VS Code, Cursor…). A plain URL with nothing secret in it: the client logs in by itself. The server's 401 points it
// to the authorization server (altea-auth-app-grants), it registers with its client metadata document, the user
// signs in and consents, and it gets a token for that endpoint only. Signum's Southwind put the user's API key in
// this URL; altea accepts no key in a URL.
//
// Lazy-load it from the Layout and show it only to users the server would let in, e.g.
//   {hasUser && AuthClient.isPermissionAuthorized(MyPermission.AccessToMCP) && <React.Suspense fallback={null}><McpLink /></React.Suspense>}

export default function McpLink(p: {
    /** Where AgentMcpServer.start mounted the server (its `path` option). */
    path?: string;
    /** The text of the link. */
    children?: React.ReactNode;
}): React.JSX.Element {
    function show(e: React.MouseEvent<any>): void {
        e.preventDefault();
        const url = window.location.origin + AppContext.toAbsoluteUrl(p.path ?? "/api/mcp");
        void MessageModal.show({
            title: McpMessage.McpServer.niceToString(),
            buttons: "ok",
            message: (
                <div className="sf-mcp-link">
                    <p>{McpMessage.AddThisAddressToYourMcpClientAsARemoteServer.niceToString()}</p>
                    <div className="d-flex align-items-start gap-2 mb-3">
                        <code className="mb-0 text-break">{url}</code>
                        <CopyButton getText={() => url} title={McpMessage.Copy.niceToString()}>{McpMessage.Copy.niceToString()}</CopyButton>
                    </div>
                    <p className="mb-1">{McpMessage.TheClientOpensThisApplicationToSignYouInAndAsksForYourConsentNoKeyOrPasswordGoesIntoIt.niceToString()}</p>
                    <p className="text-muted mb-0">{McpMessage.AClientUsedHereForTheFirstTimeMayWaitUntilAnAdministratorApprovesIt.niceToString()}</p>
                </div>
            ),
        });
    }

    return <LinkButton className="nav-link sf-mcp" onClick={show} title={McpMessage.McpServer.niceToString()}>{p.children ?? "MCP"}</LinkButton>;
}
