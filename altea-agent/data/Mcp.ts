import { msg } from "@altea/altea/data/utils/localization";

/** The texts of the MCP link (client/McpLink): the address of the app's MCP server, for a user to give their MCP client. */
export const McpMessage = {
    McpServer: msg("MCP server"),
    AddThisAddressToYourMcpClientAsARemoteServer: msg("Add this address to your MCP client (Claude, VS Code, Cursor…) as a remote server:"),
    Copy: msg("Copy"),
    TheClientOpensThisApplicationToSignYouInAndAsksForYourConsentNoKeyOrPasswordGoesIntoIt:
        msg("The client opens this application to sign you in and asks for your consent. No key or password goes into the client."),
    AClientUsedHereForTheFirstTimeMayWaitUntilAnAdministratorApprovesIt:
        msg("A client used here for the first time may wait until an administrator approves it."),
};
