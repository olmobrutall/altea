import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { PrimaryKey } from "@altea/altea/data/entity";
import { AppClientType, isLoopback } from "../data/AppGrants";

// The OAuth 2.0 protocol pieces of App Grants (RFC 6749 authorization code + refresh token, RFC 7636 PKCE, RFC 7009
// revocation, RFC 8252 loopback redirects), as pure functions: no database, no HTTP. Signum delegates them to
// OpenIddict in its "degraded mode" (no stores: self-contained codes and refresh tokens, the clients are AppEntity);
// this is the same design written out. AppGrantsServer wires them to the routes.

/** The standard error codes this server answers with. */
export type OAuthError = "invalid_request" | "invalid_client" | "invalid_grant" | "unauthorized_client"
    | "unsupported_grant_type" | "unsupported_response_type" | "access_denied" | "server_error"
    | "invalid_target"; // RFC 8707: a `resource` this server does not serve

export class OAuthException extends Error {
    constructor(readonly error: OAuthError, readonly description: string) {
        super(`${error}: ${description}`);
    }
}

// ---- sealed codes and refresh tokens -------------------------------------------------------------------------

/** An authorization code: exchanged once (by `id`), for the client and redirect URL it was issued to, proving PKCE. */
export interface CodePayload {
    t: "code";
    id: string;
    client: string;
    user: PrimaryKey;
    grant: PrimaryKey;
    redirectUri: string;
    challenge: string;
    offline: boolean;
    /** The protected resource the token is for (its path), when the client named one. */
    resource?: string;
    /** The scopes granted, `offline_access` included. Absent in a code sealed before resources existed. */
    scopes?: string[];
    /** Expiry, epoch milliseconds. */
    exp: number;
}

export interface RefreshPayload {
    t: "refresh";
    client: string;
    user: PrimaryKey;
    grant: PrimaryKey;
    resource?: string;
    scopes?: string[];
    exp: number;
}

export type SealedPayload = CodePayload | RefreshPayload;

const sealVersion = 1;
const nonceSize = 12;
const tagSize = 16;

/** AES-256-GCM, base64url: any modified byte makes `unseal` answer null. */
export function seal(key: Buffer, payload: SealedPayload): string {
    const nonce = randomBytes(nonceSize);
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: tagSize });
    const encrypted = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), "utf8")), cipher.final()]);
    return Buffer.concat([Buffer.from([sealVersion]), nonce, encrypted, cipher.getAuthTag()]).toString("base64url");
}

export function unseal(key: Buffer, token: string | undefined): SealedPayload | null {
    if (token == null || token === "")
        return null;
    try {
        const data = Buffer.from(token, "base64url");
        if (data.length < 1 + nonceSize + tagSize || data[0] !== sealVersion)
            return null;
        const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(1, 1 + nonceSize), { authTagLength: tagSize });
        decipher.setAuthTag(data.subarray(data.length - tagSize));
        const plain = Buffer.concat([decipher.update(data.subarray(1 + nonceSize, data.length - tagSize)), decipher.final()]);
        return JSON.parse(plain.toString("utf8")) as SealedPayload;
    } catch {
        return null;
    }
}

// ---- PKCE (RFC 7636), S256 only -------------------------------------------------------------------------------

const pkceValue = /^[A-Za-z0-9\-._~]{43,128}$/;

export function isValidCodeChallenge(challenge: string | undefined, method: string | undefined): boolean {
    return challenge != null && pkceValue.test(challenge) && method === "S256";
}

export function verifyPkce(verifier: string | undefined, challenge: string): boolean {
    if (verifier == null || !pkceValue.test(verifier))
        return false;
    const computed = createHash("sha256").update(verifier, "ascii").digest("base64url");
    return safeEqual(computed, challenge);
}

// ---- clients ------------------------------------------------------------------------------------------------

/**
 * Exact match with a registered redirect URL. For public Apps a registered loopback URL also matches any port
 * (RFC 8252 §7.3), because native apps (CLI, MCP clients) listen on a random free port.
 */
export function isRegisteredRedirectUrl(app: { clientType: AppClientType; redirectUrls: { url: string }[] }, redirectUrl: string | undefined): boolean {
    if (redirectUrl == null)
        return false;
    let requested: URL;
    try {
        requested = new URL(redirectUrl);
    } catch {
        return false;
    }

    return app.redirectUrls.some(({ url }) => {
        if (url === redirectUrl)
            return true;
        if (app.clientType !== AppClientType.Public || !isLoopback(requested))
            return false;
        let registered: URL;
        try {
            registered = new URL(url);
        } catch {
            return false;
        }
        return isLoopback(registered) && registered.protocol === requested.protocol && registered.hostname === requested.hostname &&
            registered.pathname === requested.pathname && registered.search === requested.search && requested.hash === "";
    });
}

/** A new random client secret (256 bits, base64url). Only its `hashSecret` is stored. */
export function newSecret(): string {
    return randomBytes(32).toString("base64url");
}

/** SHA-256 is enough: the secrets are random, not chosen by people. */
export function hashSecret(secret: string): string {
    return createHash("sha256").update(secret, "utf8").digest("base64");
}

/** Whether `secret` is one of the current secrets, comparing every one in constant time. */
export function verifySecret(secrets: { hash: string; expired: boolean }[], secret: string | undefined): boolean {
    if (secret == null || secret === "")
        return false;
    const hash = hashSecret(secret);
    return secrets.reduce((found, s) => safeEqual(hash, s.hash) && !s.expired || found, false);
}

export interface ClientCredentials {
    clientId: string | undefined;
    clientSecret: string | undefined;
    /** Sent as HTTP Basic, so a failure is answered with 401 and WWW-Authenticate. */
    basic: boolean;
}

/** `client_secret_basic` (RFC 6749 §2.3.1) or `client_secret_post`; never both. */
export function readClientCredentials(authorization: string | undefined, form: Record<string, string>): ClientCredentials {
    if (authorization != null && /^Basic /i.test(authorization)) {
        if (form["client_secret"] != null)
            throw new OAuthException("invalid_request", "The client authenticated with more than one method");
        const decoded = Buffer.from(authorization.slice(6).trim(), "base64").toString("utf8");
        const colon = decoded.indexOf(":");
        if (colon < 0)
            throw new OAuthException("invalid_client", "Malformed Basic credentials");
        const clientId = decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, " "));
        if (form["client_id"] != null && form["client_id"] !== clientId)
            throw new OAuthException("invalid_request", "The client_id does not match the Basic credentials");
        return { clientId, clientSecret: decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, " ")), basic: true };
    }
    return { clientId: form["client_id"], clientSecret: form["client_secret"], basic: false };
}

/** Confidential Apps must send one of their secrets, public ones none. Null when the client is valid. */
export function clientError(app: { clientType: AppClientType } | null, secretValid: boolean, sentSecret: boolean): string | null {
    if (app == null)
        return "Unknown or suspended client_id";
    if (app.clientType === AppClientType.Confidential && !secretValid)
        return "Invalid client_secret";
    if (app.clientType === AppClientType.Public && sentSecret)
        return "Public clients have no client_secret";
    return null;
}

// ---- request plumbing -----------------------------------------------------------------------------------------

/** An `application/x-www-form-urlencoded` body. A repeated parameter is an error (RFC 6749 §3.1, §3.2). */
export function parseForm(body: string | undefined): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [name, value] of new URLSearchParams(body ?? "")) {
        if (Object.hasOwn(result, name))
            throw new OAuthException("invalid_request", `The parameter ${name} is repeated`);
        result[name] = value;
    }
    return result;
}

/** The redirect URL with the response parameters added to its query, keeping the ones it already has. */
export function redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries(params))
        if (value != null)
            url.searchParams.set(name, value);
    return url.toString();
}

function safeEqual(a: string, b: string): boolean {
    const ba = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    return ba.length === bb.length && timingSafeEqual(ba, bb);
}
