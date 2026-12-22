import "@altea/altea/server";
import { table } from "@altea/altea/server/table";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import { WebBuilder, CustomType } from "@altea/altea/server/webApi";
import { AuthenticationException } from "@altea/altea/server/exceptions";
import { AuthTokenServer, type Authenticator } from "@altea/altea-auth/server/AuthTokenServer";
import { UserHolder } from "@altea/altea/server/userHolder";
import { UserWithClaims } from "@altea/altea/data/security";
import { UserEntity } from "@altea/altea-auth/data/User";
import type { LoginResponse } from "@altea/altea-auth/data/AuthDtos";
import { RestApiKeyEntity } from "../data/Rest";
import { RestApiKeyLogic } from "./RestApiKeyLogic";

// The authenticator that turns an API key into an authenticated user, and the two endpoints the client
// needs to show a user their key.
//
// Port of Signum.Rest's RestApiKeyServer.cs + RestApiKeyController.cs — see port/Rest.md.
export namespace RestApiKeyServer {

    let started = false;

    export function start(ws: WebBuilder): void {
        if (started)
            return;
        started = true;

        // FIRST in the chain: a request that carries an API key is authenticating with it, and must not
        // fall through to a stale bearer token.
        AuthTokenServer.authenticators.unshift(apiKeyAuthenticator);

        startRoutes(ws);
    }

    export const apiKeyAuthenticator: Authenticator = async req => {
        if (req.query(RestApiKeyLogic.apiKeyQueryParameter).length > 0)
            throw new AuthenticationException(
                `API keys are accepted only in the ${RestApiKeyLogic.apiKeyHeader} header, never in the URL.`);

        const key = req.header(RestApiKeyLogic.apiKeyHeader);
        if (key == null || key === "")
            return undefined;

        return await ExecutionMode.global(async () => {
            const cache = await RestApiKeyLogic.restApiKeyCache.value();
            const apiKey = cache.get(key);
            if (apiKey == null)
                throw new AuthenticationException("Could not authenticate with the API Key.");

            const user = await table(UserEntity).filter(q(u => u.id == apiKey.user.id)).singleOrNull();
            if (user == null)
                throw new AuthenticationException("The user of this API Key is no longer in the database.");

            return await UserWithClaims.create(user);
        });
    };

    function startRoutes(ws: WebBuilder): void {

        // A fresh key, for the editor's "generate" button. Nothing is stored — the caller puts it on the
        // entity and saves.
        ws.get("/api/restApiKey/generate",
            { res: CustomType<string>() },
            (_req, res) => {
                res.jsonTyped(RestApiKeyLogic.generateRestApiKey());
            });

        // The current user's own key, if they have one. Read in ExecutionMode.global: a user may read
        // THEIR key without being allowed to read the RestApiKey type.
        ws.get("/api/restApiKey/current",
            { res: CustomType<string | null>() },
            async (_req, res) => {
                const me = UserHolder.current()?.user;
                if (me == null) {
                    res.jsonTyped(null);
                    return;
                }
                const key = await ExecutionMode.global(async () => {
                    const found = await table(RestApiKeyEntity).filter(q(k => k.user.id == me.id)).toArray();
                    return found.length === 0 ? null : found[0]!.apiKey;
                });
                res.jsonTyped(key);
            });

        // For a headless caller trading its key (in the header) for a bearer token. The caller has ALREADY
        // been authenticated by the authenticator above, so this only mints the token. `allowAnonymous`
        // because the request carries no token yet — the gate must not reject it before the
        // authenticator's user is read back here.
        ws.get("/api/auth/loginFromApiKey",
            { res: CustomType<LoginResponse>(), allowAnonymous: true },
            async (_req, res) => {
                const current = UserHolder.current()?.user;
                if (current == null)
                    throw new AuthenticationException("No API Key was supplied.");

                const user = await ExecutionMode.global(async () =>
                    await table(UserEntity).filter(q(u => u.id == current.id)).singleOrNull());
                if (user == null)
                    throw new AuthenticationException("The user of this API Key is no longer in the database.");

                res.jsonTyped({ userEntity: user, token: await AuthTokenServer.createToken(user), authenticationType: "api-key" });
            });
    }
}
