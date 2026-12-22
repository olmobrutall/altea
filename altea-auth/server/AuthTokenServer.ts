import { createCipheriv, createDecipheriv, randomBytes, pbkdf2Sync } from "node:crypto";
import { Lite } from "@altea/altea/data/lite";
import type { Entity, PrimaryKey } from "@altea/altea/data/entity";
import type { HttpMeta } from "@altea/altea/server/webApi";
import { Temporal } from "@altea/altea/data/basics";
import { UserWithClaims, type IUserEntity } from "@altea/altea/data/security";
import { Serializer } from "@altea/altea/data/serializer";
import { AuthenticationException } from "@altea/altea/server/exceptions";
import { markStable, type StablePromise } from "@altea/altea/server/stablePromise";
import { table } from "@altea/altea/server/table";
import { UserEntity, UserState } from "../data/User";
import { RoleEntity } from "../data/Role";
import { LoginAuthMessage } from "../data/AuthMessages";
import { AuthTokenConfigurationEmbedded } from "../data/AuthToken";
import { encodeHash } from "./AuthLogic";
import { Clock } from "@altea/altea/data/utils/clock";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { UserHolder } from "@altea/altea/server/userHolder";
import { ProtectedResources } from "./ProtectedResources";

// Port of Signum.Authorization's AuthToken/AuthTokensServer.cs — see port/Auth.md.
//
// An OPAQUE bearer token: a JSON payload → AES-256-GCM ([version][nonce][ciphertext][tag], key derived
// with PBKDF2 from the encryption key) → base64. Any modified byte is rejected. The client stores it and echoes it as `Authorization: Bearer <token>`; the server
// refreshes it periodically through a New_Token header.
//
// The payload is a COMPACT hand-rolled shape — user / role id + toStr + passwordHash + creationDate —
// rather than a full serialized graph: enough to rebuild a UserWithClaims and detect a password change.
// It DOES carry the claims bag, and must: a claim is filled from the FULL user, which only the login and
// the refresh ever hold, so a claim that did not ride along would exist for one request and then vanish.
//
// No Deflate around the JSON (correctness-neutral); the byte format is otherwise Signum's.

export interface TokenPayload {
    u: PrimaryKey;          // user id
    ut: string;             // user toString
    r: PrimaryKey | null;   // role id
    rt: string | null;      // role toString
    ph: string | null;      // passwordHash (base64) — to detect a password change
    c: string;              // creationDate (ISO PlainDateTime): the last refresh, i.e. the last activity
    s?: string;             // sessionStart (ISO PlainDateTime): the login, kept on refresh and on re-login
    cl?: string;            // the CLAIMS bag, Serializer-encoded
}

// One authenticator in the chain. Returns the
// resolved user, `undefined` to fall through to the next, or throws to reject the request.
export type Authenticator = (req: AuthRequestLike, res: AuthResponseLike) => Promise<UserWithClaims | undefined>;

// Minimal request/response surface the authenticators need (kept framework-agnostic; the Express
// middleware in AuthServer adapts to it).
export interface AuthRequestLike {
    header(name: string): string | undefined;
    hasQuery(name: string): boolean;
    /**
     * A query parameter's VALUE(s) — an array because a caller may repeat a parameter, and an
     * authenticator that authenticates ON a query parameter has to notice that (@altea/altea-rest
     * rejects a request carrying more than one API key rather than picking one). `hasQuery` above
     * stays: the token authenticator only asks whether `?refreshToken` is present.
     */
    query(name: string): string[];
}
export interface AuthResponseLike {
    setHeader(name: string, value: string): void;
}

// The defaults, for a host that starts auth without a configuration row (a test starter). ONE instance,
// marked stable, so this thunk honours the same contract a cache's does.
const defaultConfiguration = markStable(Promise.resolve(new AuthTokenConfigurationEmbedded()));

export namespace AuthTokenServer {
    /**
     * The settings, read through a THUNK returning the cache's own promise, so they come off the
     * application's configuration ROW and an administrator's change takes effect without a restart.
     *
     * A thunk and not the promise itself: a captured promise keeps the value it was stamped with, so it
     * would go stale at the first invalidation. The host supplies it in `start`.
     */
    export let configuration: () => StablePromise<AuthTokenConfigurationEmbedded> = () => defaultConfiguration;
    export let authHeader = "Authorization";

    /**
     * Signum's `PrepareForWindowsAuthentication`: with integrated Windows sign-in the browser's Negotiate
     * exchange owns `Authorization`, so the bearer token moves to a header of its own — the one the
     * client's `WindowsADAuthenticator.Options.authHeader` sends it on.
     */
    export function prepareForWindowsAuthentication(): void {
        authHeader = "Altea_Authorization";
    }

    // The authenticator chain. TokenAuthenticator is the only built-in for
    // now; anonymous / allow-anonymous handling lives in the AuthServer middleware (permissive).
    export const authenticators: Authenticator[] = [];

    /** The claim holding the login time (ISO PlainDateTime), so `maxSessionDuration` cannot be extended by refreshing. */
    export const sessionStartClaim = "SessionStart";

    /**
     * The claim of a token that acts through a delegation (an App Grant) instead of with the user's full rights. Kept on
     * refresh and on re-login of the same user, so a delegated token never becomes a full one.
     */
    export const delegationClaim = "Delegation";

    /**
     * Narrows the claims (typically the Role) of a delegated token when it is created or refreshed. Throws
     * AuthenticationException when the delegation is no longer valid. Required to issue delegated tokens.
     */
    export let applyDelegation: ((userWithClaims: UserWithClaims, delegation: Lite<Entity>, isRefresh: boolean) => Promise<void>) | undefined;

    /**
     * Checks every request made with a delegated token (revocation, allowed routes). Throws to reject it. Required
     * to accept delegated tokens.
     */
    export let validateDelegatedRequest: ((meta: HttpMeta, userWithClaims: UserWithClaims, delegation: Lite<Entity>) => Promise<void>) | undefined;

    /**
     * The claim of a token issued for ONE protected resource (RFC 8707): the resource's path, e.g. `/api/mcp`. Such a
     * token is accepted only under that path (`checkAudience`), and the resource accepts no token without it. Kept on
     * refresh, like the delegation, so a refresh never widens it.
     */
    export const audienceClaim = "Audience";

    /** Refuses a token bound to a resource on any request outside it. A token without an audience passes. */
    export function checkAudience(userWithClaims: UserWithClaims, path: string): void {
        const audience = userWithClaims.claims[audienceClaim] as string | undefined;
        if (audience != null && !ProtectedResources.contains(audience, path))
            throw new AuthenticationException(`This token was issued for ${audience} only`);
    }

    /** The gate every authenticated request passes: a delegated user is checked by `validateDelegatedRequest`. */
    export async function validateDelegation(meta: HttpMeta, userWithClaims: UserWithClaims): Promise<void> {
        const delegation = userWithClaims.claims[delegationClaim] as Lite<Entity> | undefined;
        if (delegation == null)
            return;
        if (validateDelegatedRequest == null)
            throw new AuthenticationException("Delegated tokens are not accepted");
        await validateDelegatedRequest(meta, userWithClaims, delegation);
    }

    let cryptoKey: Buffer | null = null;
    let keySecret: Buffer | null = null;

    /** A 256-bit key for another purpose (e.g. the OAuth codes of App Grants), derived from the same encryption key. */
    export function deriveKey(purpose: string): Buffer {
        if (keySecret == null) throw new Error("AuthTokenServer.start was not called");
        return pbkdf2Sync(keySecret, Buffer.from(purpose, "utf8"), 100_000, 32, "sha256");
    }

    const tokenVersion = 1;
    const nonceSize = 12;
    const tagSize = 16;

    /**
     * The user a WebSocket's first-frame token stands for — the SAME authenticator chain an HTTP request
     * runs, fed a request that carries only that token. A browser WebSocket cannot send `Authorization`,
     * and a token in the query string would end up in proxy logs, so the token rides the first frame
     * (server/webSocketHub) and every hub that needs a user resolves it here.
     */
    export async function authenticateSocketToken(token: string | undefined): Promise<UserWithClaims> {
        if (token == null || token === "")
            throw new Error("No authentication token");

        // Answer on `authHeader`, not a fixed "Authorization": behind integrated Windows sign-in
        // (prepareForWindowsAuthentication) the token authenticator reads "Altea_Authorization", and the
        // fixed name made every socket login fail.
        const request = {
            header: (name: string) => name.toLowerCase() === authHeader.toLowerCase() ? `Bearer ${token}` : undefined,
            hasQuery: () => false,
            query: () => [],
        };
        const response = { setHeader: () => { /* a socket cannot carry New_Token; the next ajax refreshes */ } };

        for (const authenticator of authenticators) {
            const user = await Transaction.forceNew(() => authenticator(request as never, response as never));
            if (user != null) {
                if (user.claims[audienceClaim] != null)
                    throw new AuthenticationException(`This token was issued for ${String(user.claims[audienceClaim])} only`);
                await validateDelegation({ verb: "ws", path: "/ws" }, user);
                return user;
            }
        }
        throw new Error("The token did not resolve to a user");
    }

    /**
     * @param encryptionKey  what the token is SIGNED with. From the environment, not the configuration
     *   row: it is needed to read the very first request, before any row can be loaded.
     * @param getConfiguration  the settings row's `authTokens` member. Omitted, the defaults apply.
     */
    export function start(encryptionKey: string,
        getConfiguration?: () => StablePromise<AuthTokenConfigurationEmbedded>): void {
        if (encryptionKey == null || encryptionKey === "")
            throw new Error("AuthTokenServer.start: encryptionKey is not set");
        const secret = Buffer.from(encryptionKey, "utf8");
        keySecret = secret;
        // The configured key may be any string, so a real 256-bit key is derived from it, once.
        cryptoKey = pbkdf2Sync(secret, Buffer.from("Signum.AuthToken.v1", "utf8"), 100_000, 32, "sha256");
        if (getConfiguration != null) configuration = getConfiguration;
        authenticators.push(tokenAuthenticator);
    }

    export async function getTokenLimitDate(): Promise<Temporal.PlainDateTime> {
        const config = await configuration();
        return Clock.now.subtract({ minutes: config.refreshTokenEvery as number });
    }

    // A base64 fingerprint of the user's stored password hash (now raw binary bytes), embedded in the
    // token so a password change invalidates outstanding tokens.
    function phFingerprint(user: UserEntity): string | null {
        return user.passwordHash == null ? null : encodeHash(Buffer.from(user.passwordHash));
    }

    export interface CreateTokenOptions {
        /** The login being continued. By default the current session's of the same user, else now. */
        sessionStart?: string;
        /** Issues a delegated token. By default the current session's of the same user, so re-login never widens it. */
        delegation?: Lite<Entity>;
        /** A refresh of an existing token, not a login. */
        isRefresh?: boolean;
        /** Binds the token to one protected resource (`audienceClaim`). By default the current session's of the same user. */
        audience?: string;
    }

    export async function createToken(user: UserEntity, options?: CreateTokenOptions): Promise<string> {
        return (await createTokenWithClaims(user, options)).token;
    }

    export async function createTokenWithClaims(user: UserEntity, options: CreateTokenOptions = {}): Promise<{ token: string; userWithClaims: UserWithClaims }> {
        const role = user.role as Lite<RoleEntity> | null;
        const current = UserHolder.current();
        const sameUser = current != null && current.user.is(user) ? current : undefined;
        const sessionStart = options.sessionStart ?? sameUser?.claims[sessionStartClaim] as string | undefined ?? Clock.now.toString();
        const delegation = options.delegation ?? sameUser?.claims[delegationClaim] as Lite<Entity> | undefined;
        const audience = options.audience ?? sameUser?.claims[audienceClaim] as string | undefined;

        const userWithClaims = await UserWithClaims.create(user);
        userWithClaims.claims[sessionStartClaim] = sessionStart;
        if (audience != null)
            userWithClaims.claims[audienceClaim] = audience;
        if (delegation != null) {
            if (applyDelegation == null)
                throw new AuthenticationException("Delegated tokens are not supported");
            userWithClaims.claims[delegationClaim] = delegation;
            await applyDelegation(userWithClaims, delegation, options.isRefresh ?? false);
        }

        const payload: TokenPayload = {
            u: user.id,
            ut: user.toString(),
            r: role?.id ?? null,
            rt: role?.toString() ?? null,
            ph: phFingerprint(user),
            c: Clock.now.toString(),
            s: sessionStart,
            // Every claim a module derived from the full user rides along, so
            // a LATER request — which only ever decodes this token — sees the same bag the login did.
            // Without it a claim existed for exactly one request and `EmployeeEntity.current()` answered
            // null for the rest of the session. `Serializer.stringify`, not JSON: a claim is typically a
            // Lite, whose `entityType` is a CONSTRUCTOR that a plain stringify drops.
            cl: Serializer.stringify(userWithClaims.claims),
        };
        return { token: serializeToken(payload), userWithClaims };
    }

    // Validate the bearer token, refresh if stale, resolve the user.
    export const tokenAuthenticator: Authenticator = async (req, res) => {
        const header = req.header(authHeader);
        if (header == null || header === "")
            return undefined;

        const token = deserializeAuthHeaderToken(header);
        if (token == null)
            return undefined;

        const now = Clock.now;
        const creation = Temporal.PlainDateTime.from(token.c);

        // A token dated in the future is invalid.
        if (Temporal.PlainDateTime.compare(now.add({ seconds: 2 }), creation) < 0)
            throw new AuthenticationException(LoginAuthMessage.InvalidTokenDate0.niceToString(token.c));

        const config = await configuration();
        checkSessionLimits(token, config);

        // Too old, minted before the configured cut-off, or asked for explicitly.
        const previousTo = config.refreshAnyTokenPreviousTo;
        const requiresRefresh =
            Temporal.PlainDateTime.compare(creation, await getTokenLimitDate()) < 0 ||
            (previousTo != null && Temporal.PlainDateTime.compare(creation, previousTo) < 0) ||
            req.hasQuery("refreshToken");

        if (requiresRefresh) {
            const { newToken, userWithClaims } = await refreshToken(token);
            res.setHeader("New_Token", newToken);
            return userWithClaims;
        }
        return toUserWithClaims(token);
    };

    /**
     * A token is refreshed at most every `refreshTokenEvery`, so its creation date is the last activity
     * (`maxIdleTime`), and its session start the login (`maxSessionDuration`).
     */
    export function checkSessionLimits(token: TokenPayload, config: AuthTokenConfigurationEmbedded): void {
        const now = Clock.now;
        const creation = Temporal.PlainDateTime.from(token.c);
        const sessionStart = Temporal.PlainDateTime.from(token.s ?? token.c);

        if (config.maxIdleTime != null && Temporal.PlainDateTime.compare(creation.add({ hours: config.maxIdleTime }), now) < 0 ||
            config.maxSessionDuration != null && Temporal.PlainDateTime.compare(sessionStart.add({ hours: config.maxSessionDuration }), now) < 0)
            throw new AuthenticationException(LoginAuthMessage.YourSessionHasExpiredPleaseLogInAgain.niceToString());
    }

    /** The token's user, re-read: still in the database, active, with the same name and password. */
    export async function retrieveTokenUser(oldToken: TokenPayload): Promise<UserEntity> {
        const user = await table(UserEntity).filter(q(u => u.id == oldToken.u)).singleOrNull();
        if (user == null)
            throw new AuthenticationException(LoginAuthMessage.TheUserIsNotLongerInTheDatabase.niceToString());
        if (user.state !== UserState.Active)
            throw new AuthenticationException(LoginAuthMessage.User0IsDeactivated.niceToString(user.toString()));
        if (user.toString() !== oldToken.ut)
            throw new AuthenticationException(LoginAuthMessage.InvalidUsername.niceToString());
        if ((phFingerprint(user) ?? "") !== (oldToken.ph ?? ""))
            throw new AuthenticationException(LoginAuthMessage.InvalidPassword.niceToString());
        return user;
    }

    // Re-read the user, re-check active/name/password, re-issue the token.
    async function refreshToken(oldToken: TokenPayload): Promise<{ newToken: string; userWithClaims: UserWithClaims }> {
        const user = await retrieveTokenUser(oldToken);
        const old = toUserWithClaims(oldToken);
        const { token, userWithClaims } = await createTokenWithClaims(user, {
            sessionStart: oldToken.s ?? oldToken.c,
            delegation: old.claims[delegationClaim] as Lite<Entity> | undefined,
            audience: old.claims[audienceClaim] as string | undefined,
            isRefresh: true,
        });
        return { newToken: token, userWithClaims };
    }

    /** The user and claims a token stands for, without refreshing it. */
    export function tokenUserWithClaims(token: TokenPayload): UserWithClaims {
        return toUserWithClaims(token);
    }

    function toUserWithClaims(token: TokenPayload): UserWithClaims {
        const userLite = UserEntity.newLite(token.u, token.ut);

        // The Role fallback covers a token minted before the bag
        // was carried (an open session across a deploy): rebuilding it from the id/toString the payload has
        // always had keeps that session working until its next refresh.
        const claims = token.cl != null
            ? Serializer.parse(token.cl) as Record<string, unknown>
            : token.r != null ? { Role: RoleEntity.newLite(token.r, token.rt ?? "") } : {};

        return new UserWithClaims(userLite, { ...claims, [sessionStartClaim]: token.s ?? token.c });
    }

    export function deserializeAuthHeaderToken(authHeader: string): TokenPayload | null {
        try {
            const raw = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : authHeader;
            return deserializeToken(raw);
        } catch {
            return null;
        }
    }

    function serializeToken(payload: TokenPayload): string {
        const json = Buffer.from(JSON.stringify(payload), "utf8");
        return encrypt(json).toString("base64");
    }

    function deserializeToken(token: string): TokenPayload {
        try {
            return JSON.parse(decrypt(Buffer.from(token, "base64")).toString("utf8")) as TokenPayload;
        } catch {
            throw new AuthenticationException("Invalid token");
        }
    }

    function encrypt(data: Buffer): Buffer {
        if (cryptoKey == null) throw new Error("AuthTokenServer.start was not called");
        const nonce = randomBytes(nonceSize);
        const cipher = createCipheriv("aes-256-gcm", cryptoKey, nonce, { authTagLength: tagSize });
        const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
        return Buffer.concat([Buffer.from([tokenVersion]), nonce, encrypted, cipher.getAuthTag()]);
    }

    function decrypt(data: Buffer): Buffer {
        if (cryptoKey == null) throw new Error("AuthTokenServer.start was not called");
        if (data.length < 1 + nonceSize + tagSize || data[0] !== tokenVersion)
            throw new AuthenticationException("Invalid token");

        const decipher = createDecipheriv("aes-256-gcm", cryptoKey, data.subarray(1, 1 + nonceSize), { authTagLength: tagSize });
        decipher.setAuthTag(data.subarray(data.length - tagSize));
        return Buffer.concat([decipher.update(data.subarray(1 + nonceSize, data.length - tagSize)), decipher.final()]);
    }
}

// re-exported for symmetry.
export { encodeHash };
