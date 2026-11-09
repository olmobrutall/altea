import { test, describe } from "vitest";
import assert from "node:assert/strict";
import {
    negotiateClientHeaders, negotiateServicePrincipal, isNtlmToken,
    type KerberosClientModuleLike, type SspiClientLike,
} from "../../server/NegotiateClient";

// The outgoing Negotiate header, with `kerberos` / `node-expose-sspi` replaced: the SPN asked for and the header
// built. Getting a real ticket needs a KDC, so it is exercised on the host, not here.

const b64 = (s: string): string => Buffer.from(s, "latin1").toString("base64");

function fakeKerberos(seen: { service?: string; options?: object }, token = b64("\x60krb5-ticket")): () => Promise<KerberosClientModuleLike> {
    return async () => ({
        GSS_MECH_OID_SPNEGO: 6,
        initializeClient: async (service, options) => {
            seen.service = service;
            seen.options = options;
            return { step: async (challenge: string) => { assert.equal(challenge, ""); return token; } };
        },
    });
}

function fakeSspi(seen: { targetName?: string; deleted?: number }, token: string, status = "SEC_E_OK"): () => Promise<SspiClientLike> {
    return async () => ({
        AcquireCredentialsHandle: input => {
            assert.equal(input.credentialUse, "SECPKG_CRED_OUTBOUND");
            return { credential: "cred", tsExpiry: new Date(Date.now() + 3_600_000) };
        },
        FreeCredentialsHandle: () => {},
        InitializeSecurityContext: input => {
            seen.targetName = input.targetName;
            const bytes = Buffer.from(token, "latin1");
            return { SECURITY_STATUS: status, contextHandle: {}, SecBufferDesc: { buffers: [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer] } };
        },
        DeleteSecurityContext: () => { seen.deleted = (seen.deleted ?? 0) + 1; },
    });
}

describe("negotiateServicePrincipal", () => {
    test("is HTTP/<host>, lower-cased, without the port", () => {
        assert.equal(negotiateServicePrincipal(new URL("https://Mail.Example.LOCAL:8443/EWS/Exchange.asmx")), "HTTP/mail.example.local");
        assert.equal(negotiateServicePrincipal(new URL("http://[::1]/x")), "HTTP/::1");
    });
});

describe("isNtlmToken", () => {
    test("recognises a bare and a SPNEGO-wrapped NTLM message", () => {
        assert.equal(isNtlmToken(b64("NTLMSSP\0\x01\0\0\0")), true);
        assert.equal(isNtlmToken(b64("\x60\x28\x06\x06+\x06\x01\x05\x05\x02NTLMSSP\0\x01")), true);
        assert.equal(isNtlmToken(b64("\x60\x82krb5")), false);
    });
});

describe("negotiateClientHeaders (kerberos)", () => {
    test("asks GSSAPI for HTTP@host with SPNEGO and answers the Authorization header", async () => {
        const seen: { service?: string; options?: object } = {};
        const provider = negotiateClientHeaders({ backend: "kerberos", loadKerberos: fakeKerberos(seen) });

        const headers = await provider("https://api.example.local:444/path?q=1");

        assert.deepEqual(headers, { Authorization: "Negotiate " + b64("\x60krb5-ticket") });
        assert.equal(seen.service, "HTTP@api.example.local");
        assert.deepEqual(seen.options, { mechOID: 6 });
    });

    test("takes a URL object, a custom SPN and a client principal", async () => {
        const seen: { service?: string; options?: object } = {};
        const provider = negotiateClientHeaders({
            backend: "kerberos",
            principal: "svc@EXAMPLE.LOCAL",
            servicePrincipal: () => "HTTP/alias.example.local",
            loadKerberos: fakeKerberos(seen),
        });
        await provider(new URL("https://api.example.local/"));
        assert.equal(seen.service, "HTTP@alias.example.local");
        assert.deepEqual(seen.options, { mechOID: 6, principal: "svc@EXAMPLE.LOCAL" });
    });

    test("the module is loaded on first use only, once", async () => {
        let loads = 0;
        const inner = fakeKerberos({});
        const provider = negotiateClientHeaders({ backend: "kerberos", loadKerberos: () => { loads++; return inner(); } });
        assert.equal(loads, 0);
        await provider("https://a.example.local/");
        await provider("https://b.example.local/");
        assert.equal(loads, 1);
    });

    test("a missing module is an error that names it", async () => {
        const provider = negotiateClientHeaders({
            backend: "kerberos",
            loadKerberos: async () => { throw new Error("The 'kerberos' package is not installed"); },
        });
        await assert.rejects(provider("https://a.example.local/"), /'kerberos'/);
    });
});

describe("negotiateClientHeaders (sspi)", () => {
    test("asks Windows for HTTP/host and frees the context", async () => {
        const seen: { targetName?: string; deleted?: number } = {};
        const provider = negotiateClientHeaders({ backend: "sspi", loadSspi: fakeSspi(seen, "\x60\x82krb5", "SEC_I_CONTINUE_NEEDED") });

        const headers = await provider("https://mail.example.local/EWS/Exchange.asmx");

        assert.deepEqual(headers, { Authorization: "Negotiate " + b64("\x60\x82krb5") });
        assert.equal(seen.targetName, "HTTP/mail.example.local");
        assert.equal(seen.deleted, 1);
    });

    test("an NTLM fallback is refused with an explanation", async () => {
        const provider = negotiateClientHeaders({ backend: "sspi", loadSspi: fakeSspi({}, "\x60\x28NTLMSSP\0\x01", "SEC_I_CONTINUE_NEEDED") });
        await assert.rejects(provider("https://mail.example.local/"), /fell back to NTLM for 'HTTP\/mail\.example\.local'/);
    });

    test("a failure status names Windows' status", async () => {
        const provider = negotiateClientHeaders({ backend: "sspi", loadSspi: fakeSspi({}, "x", "SEC_E_TARGET_UNKNOWN") });
        await assert.rejects(provider("https://mail.example.local/"), /SEC_E_TARGET_UNKNOWN/);
    });
});
