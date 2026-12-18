import type { Request, Response } from "express";
import { CustomType, type HttpMeta, type WebBuilder } from "@altea/altea/server/webApi";
import { AuthenticationException, UnauthorizedAccessException } from "@altea/altea/server/exceptions";
import { UserHolder } from "@altea/altea/server/userHolder";
import * as Database from "@altea/altea/server/Database";
import { Operations } from "@altea/altea/server/operationLogic";
import type { Lite } from "@altea/altea/data/lite";
import type { Entity } from "@altea/altea/data/entity";
import type { UserWithClaims } from "@altea/altea/data/security";
import { AuthLogic } from "@altea/altea-auth/server/AuthLogic";
import { AuthTokenServer } from "@altea/altea-auth/server/AuthTokenServer";
import { ProtectedResources, type ProtectedResource } from "@altea/altea-auth/server/ProtectedResources";
import { UserEntity } from "@altea/altea-auth/data/User";
import { AppEntity, AppEntity_ClientSecret, AppGrantsMessage, AppOperation, AppOrigin, AppState, GrantEntity, type AppClientType } from "../data/AppGrants";
import type { AuthorizeInfo } from "../data/AppGrantsDtos";
import { AppGrantsLogic } from "./AppGrantsLogic";
import {
    OAuthException, type CodePayload, type RefreshPayload, clientError, hashSecret, isRegisteredRedirectUrl, isValidCodeChallenge,
    newSecret, parseForm, readClientCredentials, redirectWith, seal, unseal, verifyPkce,
} from "./OAuthProtocol";

// Port of Signum.Authorization.AppGrants' AppGrantsServer.cs and AppGrantsController.cs — see port/AppGrants.md.
//
// This application is the OAuth authorization server of its Apps: /api/connect/authorize (the consent page in the
// SPA decides), /api/connect/token (the access token is a delegated altea token, user ∩ App) and
// /api/connect/revoke. Codes and refresh tokens are sealed with a key derived from the auth token key, so they
// survive restarts and work on every server.

export namespace AppGrantsServer {

    /**
     * Routes Apps may not call, as "verb path". Everything else is governed by the role, which for an App is the
     * intersection with the Grant's role. What is left is what would give the App a credential with the user's FULL
     * rights that outlives the Grant: setting a password. Hosts add theirs.
     */
    export const deniedRoutes = new Set<string>(["post /api/auth/changePassword"]);

    export let refreshTokenLifetimeDays = 30;

    let sealKey: Buffer;
    let allowHttp = false;

    /** @param options.allowHttp  only for development: accept the OAuth requests without https. */
    export function start(ws: WebBuilder, options: { allowHttp?: boolean } = {}): void {
        if (!AppGrantsLogic.isStarted())
            throw new Error("Call AppGrantsLogic.start before AppGrantsServer.start");

        sealKey = AuthTokenServer.deriveKey("Altea.AppGrants.v1");
        allowHttp = options.allowHttp ?? false;
        AuthTokenServer.validateDelegatedRequest = validateDelegatedRequest;

        ws.get("/.well-known/oauth-authorization-server", { res: CustomType<object>(), allowAnonymous: true },
            (req, res) => { res.json(metadata(req)); });
        ws.get("/.well-known/openid-configuration", { res: CustomType<object>(), allowAnonymous: true },
            (req, res) => { res.json(metadata(req)); });

        // The SPA keeps its token in the browser, not in a cookie, so the user is identified by the consent page,
        // which signs in if needed and posts back here.
        ws.get("/api/connect/authorize", { allowAnonymous: true }, async (req, res) => {
            let query: Record<string, string>;
            try {
                query = queryOf(req);
            } catch (e) {
                return void sendError(res, e as OAuthException);
            }
            if (!await checkAuthorizeRequest(req, res, query))
                return;
            res.redirect(302, req.baseUrl + "/appGrants/authorize?" + new URLSearchParams(query).toString());
        });

        // Posted by the consent page as a form (a full page navigation, so the browser follows the redirect back
        // to the App), with the original request, the user's altea token, the chosen Grant and the decision.
        ws.post("/api/connect/authorize", { req: CustomType<string>(), allowAnonymous: true }, async (req, res) => {
            let form: Record<string, string>;
            try {
                form = parseForm(bodyOf(req));
            } catch (e) {
                return void sendError(res, e as OAuthException);
            }

            const app = await checkAuthorizeRequest(req, res, form);
            if (app == null)
                return;

            const deny = (description: string): void =>
                res.redirect(302, redirectWith(form["redirect_uri"]!, { error: "access_denied", error_description: description, state: form["state"], iss: issuerOf(req) }));

            if (app.state === AppState.PendingApproval)
                return deny(AppGrantsMessage.TheApp0IsWaitingForAnAdministratorToApproveIt.niceToString(app.toString()));
            if (form["decision"] !== "allow")
                return deny("The user denied the access");

            let user: UserEntity;
            try {
                user = await authenticateUser(form["altea_token"]);
            } catch (e) {
                if (e instanceof AuthenticationException)
                    return deny(e.message);
                throw e;
            }

            const grant = await AppGrantsLogic.getActiveGrant(app.toLite(), user.toLite());
            if (grant == null || String(grant.grant.id) !== form["grant"])
                return deny("No active Grant of this user for this App");

            const resource = resolveResource(req, form["resource"]); // already checked by checkAuthorizeRequest
            const scopes = grantedScopes(form, resource);
            const code: CodePayload = {
                t: "code",
                id: AppGrantsLogic.newCodeId(),
                client: app.clientId,
                user: user.id,
                grant: grant.grant.id,
                redirectUri: form["redirect_uri"]!,
                challenge: form["code_challenge"]!,
                offline: scopes.includes("offline_access"),
                ...(resource != undefined ? { resource: resource.path } : {}),
                scopes,
                exp: Date.now() + AppGrantsLogic.authorizationCodeLifetimeMinutes * 60_000,
            };

            res.redirect(302, redirectWith(code.redirectUri, { code: seal(sealKey, code), state: form["state"], iss: issuerOf(req) }));
        });

        // The App exchanges the code (or a refresh token) for the delegated altea token, plus a new refresh token.
        ws.post("/api/connect/token", { req: CustomType<string>(), allowAnonymous: true }, async (req, res) => {
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Pragma", "no-cache");
            let basic = false;
            try {
                requireHttps(req);
                const form = parseForm(bodyOf(req));
                const credentials = readClientCredentials(req.header("authorization"), form);
                basic = credentials.basic;
                const app = await authenticateClient(credentials);

                const grantType = form["grant_type"];
                let sealed: CodePayload | RefreshPayload;
                if (grantType === "authorization_code") {
                    const code = unseal(sealKey, form["code"]);
                    if (code?.t !== "code" || code.exp < Date.now() || code.client !== app.clientId)
                        throw new OAuthException("invalid_grant", "Invalid or expired code");
                    if (form["redirect_uri"] !== code.redirectUri)
                        throw new OAuthException("invalid_grant", "The redirect_uri does not match the authorization request");
                    if (!verifyPkce(form["code_verifier"], code.challenge))
                        throw new OAuthException("invalid_grant", "Invalid code_verifier");
                    if (!await AppGrantsLogic.markCodeAsUsed(code.id))
                        throw new OAuthException("invalid_grant", "The code has already been used");
                    sealed = code;
                } else if (grantType === "refresh_token") {
                    const refresh = unseal(sealKey, form["refresh_token"]);
                    if (refresh?.t !== "refresh" || refresh.exp < Date.now() || refresh.client !== app.clientId)
                        throw new OAuthException("invalid_grant", "Invalid or expired refresh token");
                    sealed = refresh;
                } else {
                    throw new OAuthException("unsupported_grant_type", `Unsupported grant_type '${grantType}'`);
                }

                // RFC 8707: the token request may name the resource again, and then it must be the one consented to.
                if (form["resource"] != undefined && resolveResource(req, form["resource"])?.path !== sealed.resource)
                    throw new OAuthException("invalid_target", "The resource does not match the authorization request");

                const grant = GrantEntity.newLite(sealed.grant);
                const grantInfo = (await AppGrantsLogic.activeGrants.value()).get(grant.key());
                if (grantInfo == null || !grantInfo.app.is(app) || grantInfo.user.id !== sealed.user)
                    throw new OAuthException("invalid_grant", AppGrantsMessage.TheAccessOf0HasBeenRevoked.niceToString(grant.toString()));

                const user = await AuthLogic.withDisabled(() => Database.retrieve(UserEntity, grantInfo.user.id));

                let accessToken: string;
                try {
                    accessToken = await UserHolder.withScope(() => AuthTokenServer.createToken(user, {
                        delegation: grant,
                        ...(sealed.resource != undefined ? { audience: sealed.resource } : {}),
                    }));
                } catch (e) {
                    if (e instanceof AuthenticationException)
                        throw new OAuthException("invalid_grant", e.message);
                    throw e;
                }

                const offline = sealed.t === "refresh" || sealed.offline;
                // A code or refresh token sealed before resources existed has no `scopes`: it was offline_access.
                const scopes = sealed.scopes ?? (offline ? ["offline_access"] : []);
                res.json({
                    access_token: accessToken,
                    token_type: "Bearer",
                    expires_in: AppGrantsLogic.maxDelegatedSessionHours * 3600,
                    ...(offline ? {
                        refresh_token: seal(sealKey, {
                            t: "refresh", client: app.clientId, user: sealed.user, grant: sealed.grant,
                            ...(sealed.resource != undefined ? { resource: sealed.resource } : {}),
                            scopes,
                            exp: Date.now() + refreshTokenLifetimeDays * 86_400_000,
                        } satisfies RefreshPayload),
                    } : {}),
                    ...(scopes.length > 0 ? { scope: scopes.join(" ") } : {}),
                });
            } catch (e) {
                if (!(e instanceof OAuthException))
                    throw e;
                sendError(res, e, basic);
            }
        });

        // RFC 7009: revoking a refresh token, e.g. when the user disconnects in the App, revokes the whole Grant, so the
        // next connection asks for consent again. Unknown or invalid tokens are ignored, as the RFC requires.
        ws.post("/api/connect/revoke", { req: CustomType<string>(), allowAnonymous: true }, async (req, res) => {
            let basic = false;
            try {
                requireHttps(req);
                const form = parseForm(bodyOf(req));
                const credentials = readClientCredentials(req.header("authorization"), form);
                basic = credentials.basic;
                const app = await authenticateClient(credentials);

                const sealed = unseal(sealKey, form["token"]);
                if (sealed?.t === "refresh" && sealed.client === app.clientId)
                    await AppGrantsLogic.revokeGrant(GrantEntity.newLite(sealed.grant), app.clientId);

                res.status(200).end();
            } catch (e) {
                if (!(e instanceof OAuthException))
                    throw e;
                sendError(res, e, basic);
            }
        });

        // What the consent page shows: the App and the user's active Grant for it, if any. For signed-in users, not Apps.
        ws.get("/api/appGrants/authorizeInfo", { res: CustomType<AuthorizeInfo>() }, async (req, res) => {
            if (UserHolder.current()?.claims[AuthTokenServer.delegationClaim] != null)
                throw new UnauthorizedAccessException("Apps cannot grant access to other Apps");

            const query = queryOf(req);
            const app = await AppGrantsLogic.getAuthorizingApp(query["client_id"]);
            if (app == null)
                throw new Error(`Unknown client_id '${query["client_id"] ?? ""}'`);
            if (app.state === AppState.Suspended)
                throw new Error(AppGrantsMessage.TheApp0IsSuspended.niceToString(app.toString()));
            if (!isRegisteredRedirectUrl(app, query["redirect_uri"]))
                throw new Error("The redirect_uri is not registered for this client");

            const pendingApproval = app.state === AppState.PendingApproval;
            const grant = pendingApproval ? undefined : await AppGrantsLogic.getActiveGrant(app.toLite(), UserEntity.current()!);
            res.jsonTyped({
                app: app.toLite(),
                description: app.description,
                skipConsent: app.skipConsent,
                grant: grant?.grant ?? null,
                resource: resolveResource(req, query["resource"])?.niceName() ?? null,
                clientHost: app.origin === AppOrigin.Metadata ? new URL(app.clientId).host : null,
                pendingApproval,
            });
        });

        // Adds a new client secret to a confidential App and returns it: it is stored only as a hash.
        ws.post("/api/appGrants/app/:id/generateSecret", { req: CustomType<string | null>(), res: CustomType<string>() }, async (req, res) => {
            const description = await req.jsonTyped();
            const app = await Database.retrieve(AppEntity, AppEntity.parseId(String(req.params["id"])));
            const secret = newSecret();
            app.clientSecrets.push(AppEntity_ClientSecret.create({ hash: hashSecret(secret), description: description ?? null }));
            await Operations.execute(app, AppOperation.Save);
            res.jsonTyped(secret);
        });
    }

    /** RFC 8414 metadata, for clients that discover the endpoints (MCP clients do). */
    /** This server as an OAuth issuer; an MCP endpoint's protected-resource metadata must name it identically. */
    function issuerOf(req: Request): string {
        return `${req.protocol}://${req.get("host")}${req.baseUrl}`;
    }

    function metadata(req: Request): object {
        const issuer = issuerOf(req);
        return {
            issuer,
            authorization_endpoint: issuer + "/api/connect/authorize",
            token_endpoint: issuer + "/api/connect/token",
            revocation_endpoint: issuer + "/api/connect/revoke",
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            scopes_supported: ["offline_access", ...new Set(ProtectedResources.all().flatMap(r => r.scopes))],
            authorization_response_iss_parameter_supported: true,
            token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
            revocation_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
            ...(AppGrantsLogic.clientMetadataSupported() ? { client_id_metadata_document_supported: true } : {}),
        };
    }

    /**
     * Validates an authorization request. Without a valid client and redirect URL nothing may be redirected, so it
     * answers 400; any other problem goes back to the App as an error redirect (RFC 6749 §4.1.2.1). An App pending
     * approval passes, so the consent page can say so; the decision then refuses it.
     */
    async function checkAuthorizeRequest(req: Request, res: Response, params: Record<string, string>): Promise<AppEntity | null> {
        let app: AppEntity | null;
        try {
            app = await AppGrantsLogic.getAuthorizingApp(params["client_id"]);
        } catch (e) {
            if (!(e instanceof OAuthException))
                throw e;
            sendError(res, e);
            return null;
        }
        if (app == null || app.state === AppState.Suspended) {
            sendError(res, new OAuthException("invalid_client", "Unknown or suspended client_id"));
            return null;
        }
        const redirectUri = params["redirect_uri"];
        if (!isRegisteredRedirectUrl(app, redirectUri)) {
            sendError(res, new OAuthException("invalid_request", "The redirect_uri is not registered for this client"));
            return null;
        }

        const error = (code: string, description: string): null => {
            res.redirect(302, redirectWith(redirectUri!, { error: code, error_description: description, state: params["state"], iss: issuerOf(req) }));
            return null;
        };

        if (!allowHttp && !req.secure)
            return error("invalid_request", "This server requires https");
        if (params["response_type"] !== "code")
            return error("unsupported_response_type", "Only response_type=code is supported");
        if (!isValidCodeChallenge(params["code_challenge"], params["code_challenge_method"]))
            return error("invalid_request", "A code_challenge with code_challenge_method=S256 is required");
        try {
            resolveResource(req, params["resource"]);
        } catch (e) {
            if (!(e instanceof OAuthException))
                throw e;
            return error(e.error, e.description);
        }

        return app;
    }

    async function authenticateClient(credentials: { clientId: string | undefined; clientSecret: string | undefined }): Promise<AppEntity> {
        const app = await AppGrantsLogic.getActiveApp(credentials.clientId);
        const secretValid = app != null && AppGrantsLogic.isValidSecret(app, credentials.clientSecret);
        const error = clientError(app as { clientType: AppClientType } | null, secretValid, credentials.clientSecret != null);
        if (error != null)
            throw new OAuthException("invalid_client", error);
        return app!;
    }

    /**
     * An altea token of the user's own session (not of an App: Apps cannot consent for other Apps), still valid. It
     * comes in the form, not in a header, because the consent page posts a full page navigation.
     */
    async function authenticateUser(rawToken: string | undefined): Promise<UserEntity> {
        const token = rawToken == null || rawToken === "" ? null : AuthTokenServer.deserializeAuthHeaderToken(rawToken);
        if (token == null)
            throw new AuthenticationException("Not signed in");

        if (AuthTokenServer.tokenUserWithClaims(token).claims[AuthTokenServer.delegationClaim] != null)
            throw new AuthenticationException("Apps cannot grant access to other Apps");

        AuthTokenServer.checkSessionLimits(token, await AuthTokenServer.configuration());
        return await AuthLogic.withDisabled(() => AuthTokenServer.retrieveTokenUser(token));
    }

    async function validateDelegatedRequest(meta: HttpMeta, _user: UserWithClaims, delegation: Lite<Entity>): Promise<void> {
        if (delegation.entityType !== GrantEntity || !(await AppGrantsLogic.activeGrants.value()).has(delegation.key()))
            throw new AuthenticationException(AppGrantsMessage.TheAccessOf0HasBeenRevoked.niceToString(delegation.toString()));

        if (deniedRoutes.has(`${meta.verb.toLowerCase()} ${meta.path}`))
            throw new UnauthorizedAccessException(AppGrantsMessage.ThisEndpointIsNotAvailableToApps.niceToString());
    }

    function requireHttps(req: Request): void {
        if (!allowHttp && !req.secure)
            throw new OAuthException("invalid_request", "This server requires https");
    }

    function sendError(res: Response, e: OAuthException, basic = false): void {
        if (e.error === "invalid_client" && basic)
            res.setHeader("WWW-Authenticate", "Basic");
        res.status(e.error === "invalid_client" && basic ? 401 : 400).json({ error: e.error, error_description: e.description });
    }

    function bodyOf(req: Request): string {
        return typeof req.body === "string" ? req.body : "";
    }

    /** The query string, single-valued: a repeated parameter is an error (RFC 6749 §3.1). */
    function queryOf(req: Request): Record<string, string> {
        const url = req.originalUrl;
        const q = url.indexOf("?");
        return parseForm(q < 0 ? "" : url.slice(q + 1));
    }

    function scopesOf(params: Record<string, string>): string[] {
        return (params["scope"] ?? "").split(" ").filter(s => s !== "");
    }

    /**
     * The protected resource a `resource` parameter names (RFC 8707): an absolute URL on this server, without a
     * fragment, whose path a module registered. Undefined when the client named none: the token is then for the
     * whole API, as it always was.
     */
    function resolveResource(req: Request, value: string | undefined): ProtectedResource | undefined {
        if (value == undefined)
            return undefined;
        let url: URL;
        try {
            url = new URL(value);
        } catch {
            throw new OAuthException("invalid_target", "The resource must be an absolute URL");
        }
        const resource = url.hash === "" && url.origin === new URL(issuerOf(req)).origin
            ? ProtectedResources.get(url.pathname.replace(/\/$/, ""))
            : undefined;
        if (resource == undefined)
            throw new OAuthException("invalid_target", `This server does not serve the resource ${value}`);
        return resource;
    }

    /** What is asked for and offered: `offline_access`, and the resource's own scopes. Anything else is ignored, as before. */
    function grantedScopes(params: Record<string, string>, resource: ProtectedResource | undefined): string[] {
        const known = new Set(["offline_access", ...(resource?.scopes ?? [])]);
        return [...new Set(scopesOf(params).filter(s => known.has(s)))];
    }
}
