import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import type { LookupAddress } from "node:dns";
import { isValidRedirectUrl } from "../data/AppGrants";
import { OAuthException } from "./OAuthProtocol";

// OAuth Client ID Metadata Documents (CIMD, draft-ietf-oauth-client-id-metadata-document), the client registration
// MCP hosts use: the `client_id` is an https URL serving a JSON document with the client's name and redirect URLs.
// The server fetches a URL its caller chose, so the fetch is guarded against SSRF: https only, the host resolved
// once and every address public, the connection pinned to the checked address (no second resolution to rebind),
// no redirects followed, small size and time limits. No database here: AppGrantsLogic turns a document into an App.

/** What this server takes from a client metadata document. */
export interface ClientMetadata {
    clientId: string;
    /** The host serving the document, lower case: what actually identifies the client. */
    host: string;
    /** `client_name`, or the host when the document has none. Not verified: the consent page shows the host next to it. */
    clientName: string;
    redirectUris: string[];
    /** The whole document as published (`client_uri`, `software_id`, `logo_uri`…), for the Host's own decisions. */
    document: Readonly<Record<string, unknown>>;
}

export interface FetchedClientMetadata {
    metadata: ClientMetadata;
    /** How long it may be reused, from the response's Cache-Control, clamped to [5 minutes, 24 hours]. */
    maxAgeMs: number;
}

export const maxDocumentBytes = 10 * 1024;
export const fetchTimeoutMs = 5_000;
const minMaxAgeMs = 5 * 60_000;
const defaultMaxAgeMs = 60 * 60_000;
const maxMaxAgeMs = 24 * 60 * 60_000;
const maxClientIdLength = 200; // AppEntity.clientId

/**
 * Whether the `client_id` asks for the CIMD path: it starts with `https://`. A plain id (`altea-cli`) does not.
 * Such a URL must also be a valid document URL, or the request is refused with `invalid_client`.
 */
export function isClientIdUrl(clientId: string | undefined): clientId is string {
    return clientId != null && clientId.toLowerCase().startsWith("https://");
}

/** The document URL of a CIMD `client_id`: https, a path, no fragment, credentials or dot segments, not too long. */
export function parseClientIdUrl(clientId: string): URL {
    const fail = (why: string): never => { throw new OAuthException("invalid_client", `The client_id is not a valid client metadata URL: ${why}`); };
    if (clientId.length > maxClientIdLength)
        fail(`longer than ${maxClientIdLength} characters`);
    let url: URL;
    try {
        url = new URL(clientId);
    } catch {
        return fail("not an absolute URL");
    }
    if (url.protocol !== "https:")
        fail("not https");
    if (url.username !== "" || url.password !== "")
        fail("it contains credentials");
    if (clientId.includes("#"))
        fail("it has a fragment");
    if (url.pathname === "/" || url.pathname === "")
        fail("it has no path");
    if (/\/\.\.?(\/|$)/.test(clientId.slice(url.origin.length)))
        fail("it has dot segments");
    return url;
}

// Addresses a public client metadata document is never served from: private, loopback, link-local, shared (CGNAT),
// documentation, benchmarking, multicast, reserved; NAT64 addresses, which would reach the IPv4 ones by another name;
// unique-local and site-local IPv6. IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) need no rule of their own: BlockList
// checks them against the IPv4 rules (and a rule for ::ffff:0:0/96 would block every IPv4 address).
const blocked = new BlockList();
for (const [net, prefix] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
    ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
    ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const)
    blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
    ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64],
    ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const)
    blocked.addSubnet(net, prefix, "ipv6");

/** Whether a server may connect to this address on a stranger's behalf. */
export function isPublicAddress(address: string): boolean {
    const family = isIP(address);
    if (family === 0)
        return false;
    return !blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}

/** The document's claims, checked: its `client_id` is the URL it was fetched from, and it is a public client. */
export function validateClientMetadata(url: string, document: unknown): ClientMetadata {
    const fail = (why: string): never => { throw new OAuthException("invalid_client", `Invalid client metadata document: ${why}`); };
    if (document == null || typeof document !== "object" || Array.isArray(document))
        return fail("not a JSON object");
    const d = document as Record<string, unknown>;

    if (d["client_id"] !== url)
        fail("its client_id is not the URL it was fetched from");
    if (d["client_secret"] != null || d["client_secret_expires_at"] != null)
        fail("it contains a client secret");
    const method = d["token_endpoint_auth_method"];
    if (method != null && method !== "none")
        fail(`token_endpoint_auth_method '${String(method)}' is not supported, only 'none'`);

    const redirectUris = d["redirect_uris"];
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || !redirectUris.every(r => typeof r === "string"))
        fail("redirect_uris must be a non-empty array of strings");
    const invalid = (redirectUris as string[]).find(r => !isValidRedirectUrl(r));
    if (invalid != null)
        fail(`${invalid} is not a valid redirect URL`);

    const name = typeof d["client_name"] === "string" ? d["client_name"].trim() : "";
    const host = new URL(url).host.toLowerCase();
    return {
        clientId: url,
        host,
        clientName: name !== "" ? name.slice(0, 100) : host,
        redirectUris: [...new Set(redirectUris as string[])],
        document: Object.freeze({ ...d }),
    };
}

/** `max-age` of a Cache-Control header, clamped; `no-store`/`no-cache` and none give the minimum and the default. */
export function maxAgeOf(cacheControl: string | undefined): number {
    if (cacheControl == null)
        return defaultMaxAgeMs;
    if (/\bno-(store|cache)\b/i.test(cacheControl))
        return minMaxAgeMs;
    const m = /\bmax-age=(\d+)/i.exec(cacheControl);
    if (m == null)
        return defaultMaxAgeMs;
    return Math.min(maxMaxAgeMs, Math.max(minMaxAgeMs, Number(m[1]) * 1000));
}

/** Fetches and validates a client metadata document under the SSRF guard. Any failure is an `invalid_client`. */
export async function fetchClientMetadata(clientId: string): Promise<FetchedClientMetadata> {
    const url = parseClientIdUrl(clientId);
    const fail = (why: string): never => { throw new OAuthException("invalid_client", `Could not fetch the client metadata document: ${why}`); };

    const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
    let addresses: LookupAddress[];
    if (isIP(host) !== 0)
        addresses = [{ address: host, family: isIP(host) }];
    else {
        try {
            addresses = await lookup(host, { all: true, verbatim: true });
        } catch {
            return fail(`${host} does not resolve`);
        }
    }
    if (addresses.length === 0 || !addresses.every(a => isPublicAddress(a.address)))
        fail(`${host} resolves to an address that is not public`);
    const pinned = addresses[0]!;

    const { body, cacheControl } = await new Promise<{ body: string; cacheControl: string | undefined }>((resolve, reject) => {
        const req = request(url, {
            method: "GET",
            headers: { accept: "application/json" },
            agent: false,
            timeout: fetchTimeoutMs,
            // The connection goes to the address checked above, never to a second resolution of the name.
            lookup: ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
                if (options?.all)
                    callback(null, [{ address: pinned.address, family: pinned.family }]);
                else
                    callback(null, pinned.address, pinned.family);
            }) as never,
        }, res => {
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new OAuthException("invalid_client", `Could not fetch the client metadata document: HTTP ${res.statusCode}`));
            }
            if (!/^application\/([\w.+-]*\+)?json\b/i.test(res.headers["content-type"] ?? "")) {
                res.resume();
                return reject(new OAuthException("invalid_client", "Could not fetch the client metadata document: not application/json"));
            }
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size > maxDocumentBytes) {
                    req.destroy();
                    reject(new OAuthException("invalid_client", `Could not fetch the client metadata document: larger than ${maxDocumentBytes} bytes`));
                } else
                    chunks.push(chunk);
            });
            res.on("end", () => resolve({ body: Buffer.concat(chunks).toString("utf8"), cacheControl: res.headers["cache-control"] }));
            res.on("error", reject);
        });
        req.on("timeout", () => req.destroy(new OAuthException("invalid_client", "Could not fetch the client metadata document: timed out")));
        req.on("error", e => reject(e instanceof OAuthException ? e : new OAuthException("invalid_client", `Could not fetch the client metadata document: ${e.message}`)));
        req.end();
    });

    let document: unknown;
    try {
        document = JSON.parse(body);
    } catch {
        return fail("not valid JSON");
    }
    return { metadata: validateClientMetadata(clientId, document), maxAgeMs: maxAgeOf(cacheControl) };
}
