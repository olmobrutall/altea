// OUTGOING Windows integrated authentication — .NET's `HttpClientHandler { UseDefaultCredentials = true }`: the
// `Authorization: Negotiate <token>` header that authenticates THIS process's account against another service
// (Exchange Web Services, a REST API behind IIS), the counterpart of KerberosNegotiate / SspiNegotiate, which
// check a browser's token.
//
// The provider answers a header for ONE request, so it covers Kerberos — a single message, the ticket for the
// SPN `HTTP/<host of the URL>`. NTLM needs a challenge round trip on the same connection, which a header seam
// cannot carry; a token that falls back to NTLM (no SPN for that host, no ticket) is refused with an explanation.
//
// Back ends, chosen by platform unless named:
//   - "sspi" (Windows): the logged-on / service account's credentials, through `node-expose-sspi`;
//   - "kerberos" (Linux): the credential cache (`KRB5CCNAME`, or a client keytab in `KRB5_CLIENT_KTNAME`),
//     through the `kerberos` package's GSSAPI client.
// Both are OPTIONAL dependencies, loaded on first use.

export type NegotiateHeaderProvider = (url: string | URL) => Promise<Record<string, string>>;

/** The part of the `kerberos` package's client this provider uses. */
export interface KerberosClientLike {
    step(challenge: string): Promise<string>;
}
export interface KerberosClientModuleLike {
    initializeClient(service: string, options?: { mechOID?: number; principal?: string }): Promise<KerberosClientLike>;
    readonly GSS_MECH_OID_SPNEGO?: number;
}

/** The part of `node-expose-sspi`'s `sspi` this provider uses. */
export interface SspiClientLike {
    AcquireCredentialsHandle(input: { packageName: string; credentialUse?: string }): { credential: unknown; tsExpiry: Date };
    FreeCredentialsHandle(credential: unknown): void;
    InitializeSecurityContext(input: { credential: unknown; targetName: string; cbMaxToken?: number }): {
        SECURITY_STATUS: string;
        contextHandle: unknown;
        SecBufferDesc: { buffers: ArrayBuffer[] };
    };
    DeleteSecurityContext(contextHandle: unknown): void;
}

export type NegotiateClientBackend = "kerberos" | "sspi";

export interface NegotiateClientOptions {
    /** Default: "sspi" on Windows, "kerberos" elsewhere. */
    backend?: NegotiateClientBackend;
    /** The service principal for a URL; default `HTTP/<host>` (see `negotiateServicePrincipal`). */
    servicePrincipal?: (url: URL) => string;
    /** Kerberos only: the client principal to take from the credential cache; default the cache's own. */
    principal?: string;
    /** Replaceable in tests. */
    loadKerberos?: () => Promise<KerberosClientModuleLike>;
    /** Replaceable in tests. */
    loadSspi?: () => Promise<SspiClientLike>;
}

/** `HTTP/<host>` — the SPN .NET asks for: the URL's host name, lower-cased, without its port. */
export function negotiateServicePrincipal(url: URL): string {
    return "HTTP/" + url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

/** NTLMSSP\0 — the signature of an NTLM message, bare or wrapped in SPNEGO. */
const ntlmSignature = Buffer.from("NTLMSSP\0", "latin1");

export function isNtlmToken(base64Token: string): boolean {
    return Buffer.from(base64Token, "base64").includes(ntlmSignature);
}

export function negotiateClientHeaders(options: NegotiateClientOptions = {}): NegotiateHeaderProvider {
    const backend = options.backend ?? (process.platform === "win32" ? "sspi" : "kerberos");
    const spnOf = options.servicePrincipal ?? negotiateServicePrincipal;
    const tokenFor = backend === "sspi" ? sspiTokenSource(options) : kerberosTokenSource(options);

    return async url => {
        const spn = spnOf(typeof url === "string" ? new URL(url) : url);
        const token = await tokenFor(spn);
        if (isNtlmToken(token))
            throw new Error(`Windows integrated authentication fell back to NTLM for '${spn}': no Kerberos ticket could be `
                + "obtained for it. Check that the SPN is registered for the host and that this account has a ticket-granting ticket.");
        return { Authorization: "Negotiate " + token };
    };
}

function kerberosTokenSource(options: NegotiateClientOptions): (spn: string) => Promise<string> {
    let modulePromise: Promise<KerberosClientModuleLike> | undefined;
    const load = (): Promise<KerberosClientModuleLike> => modulePromise ??= (options.loadKerberos ?? loadKerberos)();

    return async spn => {
        const kerberos = await load();
        // GSSAPI spells the SPN `HTTP@host`.
        const service = spn.replace("/", "@");
        const client = await kerberos.initializeClient(service, {
            ...(kerberos.GSS_MECH_OID_SPNEGO != null ? { mechOID: kerberos.GSS_MECH_OID_SPNEGO } : {}),
            ...(options.principal != null ? { principal: options.principal } : {}),
        });
        const token = await client.step("");
        if (!token)
            throw new Error(`GSSAPI produced no token for '${service}'.`);
        return token;
    };
}

function sspiTokenSource(options: NegotiateClientOptions): (spn: string) => Promise<string> {
    let sspiPromise: Promise<SspiClientLike> | undefined;
    const load = (): Promise<SspiClientLike> => sspiPromise ??= (options.loadSspi ?? loadSspi)();

    let credential: { credential: unknown; tsExpiry: Date } | undefined;
    const clientCredential = (sspi: SspiClientLike): unknown => {
        if (credential == null || credential.tsExpiry < new Date()) {
            if (credential != null)
                sspi.FreeCredentialsHandle(credential.credential);
            credential = sspi.AcquireCredentialsHandle({ packageName: "Negotiate", credentialUse: "SECPKG_CRED_OUTBOUND" });
        }
        return credential.credential;
    };

    return async spn => {
        const sspi = await load();
        const result = sspi.InitializeSecurityContext({ credential: clientCredential(sspi), targetName: spn, cbMaxToken: 48256 });
        try {
            // A Kerberos token is complete in one message; CONTINUE_NEEDED only asks for the server's mutual-auth reply.
            if (result.SECURITY_STATUS !== "SEC_E_OK" && result.SECURITY_STATUS !== "SEC_I_CONTINUE_NEEDED")
                throw new Error(`Windows could not create a Negotiate token for '${spn}': ${result.SECURITY_STATUS}`);
            const output = result.SecBufferDesc.buffers[0];
            if (output == null || output.byteLength === 0)
                throw new Error(`Windows produced no Negotiate token for '${spn}'.`);
            return Buffer.from(output).toString("base64");
        } finally {
            if (result.contextHandle != null) {
                try {
                    sspi.DeleteSecurityContext(result.contextHandle);
                } catch {
                    // A context that cannot be freed is no reason to fail the request.
                }
            }
        }
    };
}

async function loadKerberos(): Promise<KerberosClientModuleLike> {
    // A variable, not a literal: the optional package is resolved at run time only, never by the compiler.
    const name = "kerberos";
    try {
        const module = await import(name) as KerberosClientModuleLike & { default?: KerberosClientModuleLike };
        return typeof module.initializeClient === "function" ? module : module.default!;
    } catch (e) {
        throw new Error("The 'kerberos' package is not installed or its native part did not load (it needs the "
            + "Kerberos libraries, e.g. libkrb5 / krb5-libs, on the host).", { cause: e });
    }
}

async function loadSspi(): Promise<SspiClientLike> {
    const name = "node-expose-sspi";
    try {
        const module = await import(name) as { sspi?: SspiClientLike; default?: { sspi?: SspiClientLike } };
        const sspi = module.sspi ?? module.default?.sspi;
        if (sspi == null)
            throw new Error("it exports no `sspi`");
        return sspi;
    } catch (e) {
        throw new Error("The 'node-expose-sspi' package is not installed or did not load (it is Windows-only).", { cause: e });
    }
}
