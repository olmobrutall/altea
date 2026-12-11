import { describe, test, afterEach } from "vitest";
import assert from "node:assert/strict";
import { AzureADAuthenticationServer } from "@altea/altea-auth-azuread/server/AzureADAuthenticationServer";

// A token for this application issued to ANOTHER application would log that application in with the user's full rights.

describe("checkAuthorizedParty", () => {
    const appId = "11111111-1111-1111-1111-111111111111";
    afterEach(() => {
        AzureADAuthenticationServer.extraValidAudiences = undefined;
        AzureADAuthenticationServer.allowFullLoginFromOtherApplications = false;
    });

    test("this application, or no azp / appid, is accepted", () => {
        AzureADAuthenticationServer.checkAuthorizedParty({ azp: appId.toUpperCase() }, appId);
        AzureADAuthenticationServer.checkAuthorizedParty({ appid: appId }, appId);
        AzureADAuthenticationServer.checkAuthorizedParty({}, appId);
    });

    test("another application is rejected unless trusted as an audience or explicitly allowed", () => {
        const other = { azp: "22222222-2222-2222-2222-222222222222" };
        assert.throws(() => AzureADAuthenticationServer.checkAuthorizedParty(other, appId), /not accepted/);

        AzureADAuthenticationServer.extraValidAudiences = () => [other.azp];
        AzureADAuthenticationServer.checkAuthorizedParty(other, appId);

        AzureADAuthenticationServer.extraValidAudiences = undefined;
        AzureADAuthenticationServer.allowFullLoginFromOtherApplications = true;
        AzureADAuthenticationServer.checkAuthorizedParty(other, appId);
    });
});
