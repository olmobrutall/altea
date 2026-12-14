import type { PoolConfig } from "pg";
import { DefaultAzureCredential } from "@azure/identity";

// Connection setup for Azure Database for PostgreSQL: TLS is switched on for an Azure host, and without a
// password the connection signs in with an Azure AD token (az login, managed identity, …), renewed every
// 10 minutes and retried after 30 seconds.
export namespace AzurePostgres {

    // A postgres:// URL as a PoolConfig, field by field — the shape node-postgres and @azure/postgresql-auth
    // document for a password callback. It cannot ride beside a `connectionString`: pg merges the PARSED
    // string over the config, and parses a URL without a password as password "", which replaces the
    // callback. The caller may adjust the result (a placeholder user → the logged-in one, say) before
    // handing it to the connector. A key=value (libpq) string is passed through as `connectionString`.
    export function toPoolConfig(connectionString: string): PoolConfig {
        if (!URL.canParse(connectionString))
            return { connectionString };

        const url = new URL(connectionString);
        const config = fromUrl(url);

        if (url.password != "")
            config.password = decodeURIComponent(url.password);
        else if (url.hostname.endsWith(".postgres.database.azure.com"))
            config.password = periodicToken();
        // else: left unset, so pg falls back to PGPASSWORD / pgpass as it would for the string.

        // Azure only accepts TLS, and pg (unlike Npgsql's `Ssl Mode=Require` in the Signum settings) uses
        // it only when told to.
        if (url.hostname.endsWith(".postgres.database.azure.com") && config.ssl == null)
            config.ssl = true;

        return config;
    }

    // pg-connection-string's parse, for what such a URL carries: every query parameter as a config key, and
    // sslmode as pg 8 reads it (disable → off, no-verify → unverified, anything else → verified).
    function fromUrl(url: URL): PoolConfig {
        const c: Record<string, unknown> = Object.fromEntries(url.searchParams);
        // Only what the URL names: an absent part stays unset, so pg falls back to PGHOST / PGUSER / … .
        if (url.hostname != "")
            c["host"] = decodeURIComponent(url.hostname);
        if (url.port != "")
            c["port"] = Number(url.port);
        const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
        if (database != "")
            c["database"] = database;
        if (url.username != "")
            c["user"] = decodeURIComponent(url.username);

        const sslmode = c["sslmode"];
        delete c["sslmode"];
        if (sslmode != null)
            c["ssl"] = sslmode == "disable" ? false : sslmode == "no-verify" ? { rejectUnauthorized: false } : true;
        return c as PoolConfig;
    }

    const refresh = 10 * 60 * 1000;
    const retry = 30 * 1000;

    function periodicToken(): () => Promise<string> {
        const credential = new DefaultAzureCredential();
        let token: string | undefined;
        let next = 0;

        return async () => {
            if (token == undefined || Date.now() >= next) {
                try {
                    token = (await credential.getToken("https://ossrdbms-aad.database.windows.net/.default")).token;
                    next = Date.now() + refresh;
                } catch (e) {
                    if (token == undefined)
                        throw e;
                    next = Date.now() + retry;
                }
            }
            return token;
        };
    }
}
