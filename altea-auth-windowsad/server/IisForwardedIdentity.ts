import type { NegotiateProvider } from "./WindowsADServer";

// A `WindowsADServer.negotiateProvider` for a node host BEHIND IIS on the same machine: IIS does the Windows
// sign-in (its own Windows Authentication — Kerberos, or NTLM, checked by Windows, exactly as for the Signum
// application) and passes the authenticated account name to node in a request header. Node does no handshake.
//
// The header is a CLAIM, and only IIS may make it:
//   - IIS SETS it on every request from `{LOGON_USER}` (URL Rewrite, through an allowed server variable), so a
//     value a browser sent under the same name is overwritten, never passed on;
//   - node believes it only from a LOOPBACK peer — IIS on the same machine. From any other peer the request
//     did not come through IIS, and the header is refused (an error, logged, not a silent null);
//   - node should listen on the loopback address only (`HOST=127.0.0.1` in bpmportal), so nothing else can
//     reach it in the first place.
//
// The account name is `DOMAIN\user`, with no SID: WindowsADServer asks the directory for it only when it has to.
//
// No package, no native code, no keytab — IIS holds the SPN (`HTTP/<host>` on its application pool identity,
// or the machine account) as it does for the Signum application. See port/AuthDirectory.md for the IIS setup.

export interface IisForwardedIdentityOptions {
    /** The header IIS sets from `{LOGON_USER}`. Server variable `HTTP_X_WINDOWS_USER` → header `X-Windows-User`. */
    header?: string;
    /** Which peers may send the header. Loopback only by default (IIS on the same machine). */
    isTrustedPeer?: (remoteAddress: string | undefined) => boolean;
}

export const defaultIisUserHeader = "x-windows-user";

/** 127.0.0.0/8, ::1, and IPv4 loopback mapped into IPv6. */
export function isLoopback(address: string | undefined): boolean {
    if (address == null)
        return false;
    const v4 = address.startsWith("::ffff:") ? address.substring("::ffff:".length) : address;
    return v4 === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

interface RequestLike {
    headers?: Record<string, string | string[] | undefined>;
    socket?: { remoteAddress?: string };
}

export function iisForwardedIdentityProvider(options: IisForwardedIdentityOptions = {}): NegotiateProvider {
    const header = (options.header ?? defaultIisUserHeader).toLowerCase();
    const isTrustedPeer = options.isTrustedPeer ?? isLoopback;

    const provider: NegotiateProvider = async req => {
        const r = req as RequestLike;
        const raw = r.headers?.[header];
        const value = Array.isArray(raw) ? (raw.length == 1 ? raw[0] : undefined) : raw;
        const present = raw != null;

        // The PEER is the socket's, never `req.ip` / X-Forwarded-For: those are what a client can write.
        const peer = r.socket?.remoteAddress;
        if (!isTrustedPeer(peer)) {
            if (present)
                throw new Error(`The '${header}' header came from ${peer ?? "an unknown peer"}, which is not IIS on this machine: refused.`);
            return null;
        }

        // Anonymous access to the site (or a request that bypassed the rule): IIS sets the header empty.
        if (value == null || value.trim() === "") {
            if (Array.isArray(raw))
                throw new Error(`The '${header}' header was sent ${raw.length} times: refused.`);
            return null;
        }

        const userName = value.trim();
        // One account, not a list: a second value appended by something in front of IIS would read `a, b`.
        if (userName.includes(",") || /[\u0000-\u001f]/.test(userName))
            throw new Error(`The '${header}' header does not hold one account name: refused.`);

        return { userName, sid: null };
    };

    // IIS answered the browser's Negotiate challenge already; node must not send one of its own.
    provider.challengesBrowser = false;
    return provider;
}
