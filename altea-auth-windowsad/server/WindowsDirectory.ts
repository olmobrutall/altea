import { Client, InvalidCredentialsError } from "ldapts";
import { HeavyProfiler } from "@altea/altea/server/profiler/heavyProfiler";
import { WindowsADConfigurationEmbedded } from "../data/WindowsAD";

// The LDAP substrate every directory operation goes through: validate a credential, find a user, read
// their groups, walk a group's members, read their thumbnail photo, check whether the account is enabled.
//
// The translations worth knowing:
//  - `pc.ValidateCredentials(user, password, Negotiate)` → an LDAP SIMPLE BIND as `user@domain`. A bind that
//    succeeds proves the password; `InvalidCredentialsError` proves it wrong; anything else (host down, TLS)
//    is an infrastructure error and must NOT be reported as a bad password.
//  - `UserPrincipal.GetGroups()` is NOT transitive: .NET's `ADStoreCtx.GetGroupsMemberOf` reads the user's
//    `memberOf` (direct groups) plus the PRIMARY group (`primaryGroupID`, usually Domain Users). `getGroups`
//    does exactly that. (`GetAuthorizationGroups()` is the transitive one, via `tokenGroups`.)
//  - `GroupPrincipal.GetMembers(true)` → read the group's `member`, recurse into every member that is a
//    group, plus the users whose `primaryGroupID` is this group. `getGroupMembers` does that walk.
//  - Neither uses AD's `LDAP_MATCHING_RULE_IN_CHAIN` (`…:1.2.840.113556.1.4.1941:=`) over the base DN: the
//    DC cannot index it and evaluates EVERY user/group in the domain, which takes tens of seconds on a large
//    directory. Reading `member`/`memberOf` of the objects involved costs only as much as the group tree.
//  - Multi-valued link attributes come back in chunks of at most `MaxValRange` (1500) values
//    (`member;range=0-1499`); `readAllValues` follows the ranges, as .NET's `RangeRetriever` does.
//  - `foundUser.Enabled` → bit 2 (ACCOUNTDISABLE) of `userAccountControl`.
//
// `objectSid` arrives as RAW BYTES and must be formatted as the canonical `S-1-5-21-…` string, because
// that string is what `UserEntity.externalId` stores.
//
// See port/AuthDirectory.md.

/** One directory user, in the fields this module reads. */
export interface DirectoryUser {
    dn: string;
    sAMAccountName: string | null;
    userPrincipalName: string | null;
    displayName: string | null;
    description: string | null;
    givenName: string | null;
    surname: string | null;
    mail: string | null;
    /** The canonical SID string (`S-1-5-21-…`) — what `externalId` stores. */
    sid: string | null;
    /** Whether the account is enabled (`userAccountControl` bit 2 clear). Null when unreadable. */
    enabled: boolean | null;
    /** The DN of the user's `manager`. */
    manager: string | null;
    department: string | null;
    /** The DNs of the DIRECT groups — `getGroups` is the transitive membership. */
    memberOf: string[];
    /** Every attribute named in `WindowsDirectory.extraUserAttributes`, by that name (absent when unset). */
    attributes: Record<string, string[]>;
}

/** One directory group. */
export interface DirectoryGroupEntry {
    dn: string;
    name: string | null;
    /** The group's `objectGUID` as a lower-case uuid — what a `roleMapping` entry may name it by. */
    guid: string | null;
}

const userAttributes = [
    "distinguishedName", "sAMAccountName", "userPrincipalName", "displayName", "description",
    "givenName", "sn", "mail", "objectSid", "userAccountControl", "manager", "department", "memberOf",
];

// ldapts sends `timeLimit: 10` (seconds) on every search unless told otherwise; .NET's DirectorySearcher sends
// none and leaves it to the DC's `MaxQueryDuration` (120s by default). The transitive group search
// (`LDAP_MATCHING_RULE_IN_CHAIN`) routinely exceeds 10s on a large domain and fails with
// `TimeLimitExceededError` — so every search here sends 0 ("no client limit") and the server's own policy applies.
const noClientTimeLimit = { timeLimit: 0 } as const;

export namespace WindowsDirectory {

    /** Attributes an application reads from a user beyond the ones above (`extensionAttribute5`), returned
     *  in `DirectoryUser.attributes`. */
    export const extraUserAttributes: string[] = [];

    /**
     * Run `fn` with a connected, BOUND client. Binds as the configured lookup account when there is one,
     * else anonymously (which works when the host process itself is a domain member and the directory allows
     * it).
     */
    export async function withClient<R>(config: WindowsADConfigurationEmbedded, fn: (client: Client) => Promise<R>): Promise<R> {
        const client = new Client({ url: config.getLdapUrl() });
        // Every search through this client — including the application's own (ADSynchronizer) — defaults to no
        // client time limit; see `noClientTimeLimit`. An explicit `timeLimit` still wins.
        const search = client.search.bind(client);
        client.search = (baseDN, options, controls) => search(baseDN, { ...noClientTimeLimit, ...options }, controls);
        try {
            const bindName = config.getRegistryBindName();
            if (bindName != null && config.directoryRegistry_Password != null)
                await client.bind(bindName, config.directoryRegistry_Password);

            return await fn(client);
        } finally {
            await client.unbind().catch(() => { /* the connection is going away anyway */ });
        }
    }

    /**
     * True when the
     * password is right, false when it is wrong. Throws for anything that is NOT a credential problem, so a
     * domain controller being unreachable never looks like a bad password.
     */
    export async function validateCredentials(config: WindowsADConfigurationEmbedded, userName: string, password: string): Promise<boolean> {
        using _prof = HeavyProfiler.log("LDAP", () => "bind " + userName);

        // An EMPTY password must never be sent: an LDAP simple bind with no password is an ANONYMOUS bind,
        // which typically succeeds — and would authenticate anybody.
        if (password === "")
            return false;

        const client = new Client({ url: config.getLdapUrl() });
        try {
            await client.bind(bindNameFor(config, userName), password);
            return true;
        } catch (e) {
            if (e instanceof InvalidCredentialsError)
                return false;
            throw e;
        } finally {
            await client.unbind().catch(() => { /* ignore */ });
        }
    }

    /** One user by sAMAccountName. */
    export async function findByIdentity(config: WindowsADConfigurationEmbedded, identity: string): Promise<DirectoryUser | null> {
        const local = localNameOf(identity);
        const filter = `(&(objectCategory=person)(objectClass=user)(|(sAMAccountName=${escapeFilter(local)})`
            + `(userPrincipalName=${escapeFilter(identity)})))`;

        const found = await search(config, filter, 1);
        return found[0] ?? null;
    }

    /** One user by distinguished name — what a `manager` attribute holds. */
    export async function findByDistinguishedName(config: WindowsADConfigurationEmbedded, dn: string): Promise<DirectoryUser | null> {
        using _prof = HeavyProfiler.log("LDAP", () => "user " + dn);

        return await withClient(config, async client => {
            const { searchEntries } = await client.search(dn, {
                scope: "base",
                filter: "(&(objectCategory=person)(objectClass=user))",
                attributes: [...userAttributes, ...extraUserAttributes],
                ...noClientTimeLimit,
                explicitBufferAttributes: ["objectSid"],
            });
            return searchEntries.length === 0 ? null : toDirectoryUser(searchEntries[0]!);
        });
    }

    /** Users whose name or UPN starts with the term, capped at `limit`. */
    export async function searchUsers(config: WindowsADConfigurationEmbedded, subString: string, limit: number): Promise<DirectoryUser[]> {
        const s = escapeFilter(subString);
        const clauses = [`(sAMAccountName=*${s}*)`, `(displayName=*${s}*)`];
        if (subString.includes("@"))
            clauses.push(`(mail=${s})`);

        const filter = `(&(objectCategory=person)(objectClass=user)(|${clauses.join("")}))`;

        const found = await search(config, filter, limit);

        // One row per SID, ordered by UPN.
        const bySid = new Map<string, DirectoryUser>();
        for (const u of found)
            if (!bySid.has(u.sid ?? u.dn))
                bySid.set(u.sid ?? u.dn, u);

        return [...bySid.values()].sort((a, b) => (a.userPrincipalName ?? "").localeCompare(b.userPrincipalName ?? ""));
    }

    /**
     * `UserPrincipal.GetGroups()`: the user's DIRECT groups (`memberOf`) plus their primary group — NOT the
     * nested ones (see the header).
     */
    export async function getGroups(config: WindowsADConfigurationEmbedded, userDN: string): Promise<DirectoryGroupEntry[]> {
        using _prof = HeavyProfiler.log("LDAP", () => "groups of " + userDN);

        return await withClient(config, async client => {
            const memberOf = await readAllValues(client, userDN, "memberOf");

            const { searchEntries: [self] } = await client.search(userDN, {
                scope: "base",
                filter: "(objectClass=*)",
                attributes: ["objectSid", "primaryGroupID"],
                explicitBufferAttributes: ["objectSid"],
            });
            const primarySid = primaryGroupSid(formatSid(self?.["objectSid"]), firstString(self?.["primaryGroupID"]));

            const clauses = memberOf.map(dn => `(distinguishedName=${escapeFilter(dn)})`);
            if (primarySid != null)
                clauses.push(`(objectSid=${primarySid})`);

            const groups = await findEach(client, config.getBaseDN(), clauses, "(objectCategory=group)",
                ["distinguishedName", "cn", "objectGUID"], ["objectGUID"]);

            return groups.map(e => ({
                dn: entryDN(e),
                name: firstString(e["cn"]),
                guid: formatObjectGuid(e["objectGUID"]),
            }));
        });
    }

    /** A user reached by `getGroupMembers`. */
    export interface DirectoryGroupMember {
        dn: string;
        sAMAccountName: string | null;
    }

    /**
     * `GroupPrincipal.GetMembers(true)`: the USER members of the group, nested groups expanded, plus the users
     * whose primary group it is. Walks `member` level by level (each DN visited once, so a membership cycle
     * terminates) instead of asking the DC to evaluate `LDAP_MATCHING_RULE_IN_CHAIN` over every user.
     */
    export async function getGroupMembers(client: Client, baseDN: string, groupDN: string): Promise<DirectoryGroupMember[]> {
        using _prof = HeavyProfiler.log("LDAP", () => "members of " + groupDN);

        const users = new Map<string, DirectoryGroupMember>();
        const seen = new Set<string>([groupDN.toLowerCase()]);
        let pending = [groupDN];

        while (pending.length > 0) {
            const memberDNs: string[] = [];
            for (const g of pending)
                for (const dn of await readAllValues(client, g, "member"))
                    if (!seen.has(dn.toLowerCase())) {
                        seen.add(dn.toLowerCase());
                        memberDNs.push(dn);
                    }

            // Classify the new members in batches: users are collected, groups are expanded next round;
            // anything else (contacts, computers, foreign security principals) is not a user member.
            const entries = await findEach(client, baseDN, memberDNs.map(dn => `(distinguishedName=${escapeFilter(dn)})`),
                "(|(objectCategory=group)(&(objectCategory=person)(objectClass=user)))",
                ["distinguishedName", "objectClass", "sAMAccountName"], []);

            pending = [];
            for (const e of entries) {
                const dn = entryDN(e);
                if (strings(e["objectClass"]).some(c => c.toLowerCase() === "group"))
                    pending.push(dn);
                else
                    users.set(dn.toLowerCase(), { dn, sAMAccountName: firstString(e["sAMAccountName"]) });
            }
        }

        // Primary-group members are NOT listed in `member`; .NET adds them through `primaryGroupID` (top group only).
        const { searchEntries: [group] } = await client.search(groupDN, {
            scope: "base",
            filter: "(objectClass=*)",
            attributes: ["objectSid"],
            explicitBufferAttributes: ["objectSid"],
        });
        const rid = formatSid(group?.["objectSid"])?.split("-").pop();
        if (rid != null) {
            const { searchEntries } = await client.search(baseDN, {
                filter: `(&(objectCategory=person)(objectClass=user)(primaryGroupID=${rid}))`,
                attributes: ["distinguishedName", "sAMAccountName"],
                paged: true,
            });
            for (const e of searchEntries)
                users.set(entryDN(e).toLowerCase(), { dn: entryDN(e), sAMAccountName: firstString(e["sAMAccountName"]) });
        }

        return [...users.values()];
    }

    /**
     * Every value of a multi-valued attribute of one entry, following AD's ranged retrieval: past `MaxValRange`
     * values the server answers `member;range=0-1499` and the next chunk must be asked for explicitly.
     */
    export async function readAllValues(client: Client, dn: string, attribute: string): Promise<string[]> {
        const values: string[] = [];
        const lower = attribute.toLowerCase();
        let start = 0;
        for (;;) {
            const { searchEntries: [entry] } = await client.search(dn, {
                scope: "base",
                filter: "(objectClass=*)",
                attributes: [`${attribute};range=${start}-*`],
            });
            if (entry == null)
                return values;

            const key = Object.keys(entry).find(k => k.toLowerCase() === lower || k.toLowerCase().startsWith(lower + ";range="));
            if (key == null)
                return values;

            values.push(...strings(entry[key]));

            const end = /;range=\d+-(\d+|\*)$/i.exec(key)?.[1];
            if (end == null || end === "*")
                return values;
            start = Number(end) + 1;
        }
    }

    /** One search per batch of OR-ed clauses (a filter with thousands of clauses is refused), combined with `filter`. */
    async function findEach(client: Client, baseDN: string, clauses: string[], filter: string,
        attributes: string[], explicitBufferAttributes: string[]): Promise<Record<string, unknown>[]> {
        const result: Record<string, unknown>[] = [];
        for (let i = 0; i < clauses.length; i += 100) {
            const { searchEntries } = await client.search(baseDN, {
                filter: `(&${filter}(|${clauses.slice(i, i + 100).join("")}))`,
                attributes,
                explicitBufferAttributes,
            });
            result.push(...searchEntries);
        }
        return result;
    }

    /** The primary group's SID is the user's domain SID with the user's RID replaced by `primaryGroupID`. */
    function primaryGroupSid(userSid: string | null, primaryGroupID: string | null): string | null {
        if (userSid == null || primaryGroupID == null)
            return null;
        const at = userSid.lastIndexOf("-");
        return at < 0 ? null : userSid.substring(0, at + 1) + primaryGroupID;
    }

    function entryDN(e: Record<string, unknown>): string {
        return String(e["dn"] ?? e["distinguishedName"] ?? "");
    }

    /** The user's `thumbnailPhoto` attribute, or null. */
    export async function getThumbnailPhoto(config: WindowsADConfigurationEmbedded, userName: string): Promise<Buffer | null> {
        using _prof = HeavyProfiler.log("LDAP", () => "thumbnailPhoto of " + userName);

        return await withClient(config, async client => {
            const { searchEntries } = await client.search(config.getBaseDN(), {
                filter: `(&(objectCategory=person)(objectClass=user)(|(sAMAccountName=${escapeFilter(localNameOf(userName))})`
                    + `(userPrincipalName=${escapeFilter(userName)})))`,
                attributes: ["thumbnailPhoto"],
                ...noClientTimeLimit,
                explicitBufferAttributes: ["thumbnailPhoto"],
                sizeLimit: 1,
            });

            const raw = searchEntries[0]?.["thumbnailPhoto"];
            return Buffer.isBuffer(raw) ? raw : Array.isArray(raw) && Buffer.isBuffer(raw[0]) ? raw[0] : null;
        });
    }

    async function search(config: WindowsADConfigurationEmbedded, filter: string, sizeLimit: number): Promise<DirectoryUser[]> {
        using _prof = HeavyProfiler.log("LDAP", () => filter);

        return await withClient(config, async client => {
            const { searchEntries } = await client.search(config.getBaseDN(), {
                filter,
                attributes: [...userAttributes, ...extraUserAttributes],
                ...noClientTimeLimit,
                explicitBufferAttributes: ["objectSid"],
                sizeLimit,
            });

            return searchEntries.map(toDirectoryUser);
        });
    }

    export function toDirectoryUser(e: Record<string, unknown>): DirectoryUser {
        const uac = firstString(e["userAccountControl"]);
        const attributes: Record<string, string[]> = {};
        for (const name of extraUserAttributes)
            if (e[name] != null)
                attributes[name] = strings(e[name]);
        return {
            dn: String(e["dn"] ?? e["distinguishedName"] ?? ""),
            sAMAccountName: firstString(e["sAMAccountName"]),
            userPrincipalName: firstString(e["userPrincipalName"]),
            displayName: firstString(e["displayName"]),
            description: firstString(e["description"]),
            givenName: firstString(e["givenName"]),
            surname: firstString(e["sn"]),
            mail: firstString(e["mail"]),
            sid: formatSid(e["objectSid"]),
            // ACCOUNTDISABLE = 0x2.
            enabled: uac == null ? null : (Number(uac) & 0x2) === 0,
            manager: firstString(e["manager"]),
            department: firstString(e["department"]),
            memberOf: strings(e["memberOf"]),
            attributes,
        };
    }

    /** Bind as `user@domain`; a name that already carries a domain (UPN or DOMAIN\user) is left be. */
    function bindNameFor(config: WindowsADConfigurationEmbedded, userName: string): string {
        return userName.includes("@") || userName.includes("\\")
            ? userName
            : `${userName}@${config.domainName}`;
    }
}

/**
 * The sAMAccountName inside
 * a UPN or a `DOMAIN\user`.
 */
export function localNameOf(userName: string): string {
    const at = userName.lastIndexOf("@");
    if (at >= 0)
        return userName.substring(0, at);

    const slash = userName.indexOf("\\");
    if (slash >= 0)
        return userName.substring(slash + 1);

    return userName;
}

/** RFC 4515 filter escaping — without it a name containing `(`, `*` or `\` changes the filter's meaning. */
export function escapeFilter(value: string): string {
    return value.replace(/[\\*()\0]/g, c => "\\" + c.charCodeAt(0).toString(16).padStart(2, "0"));
}

/**
 * Format a binary `objectSid` as the canonical string .NET's `SecurityIdentifier.ToString()` produces:
 * `S-<revision>-<authority>-<subauthority>-…`. This IS the value stored in `UserEntity.externalId`, so the
 * format has to match exactly, or a database written by either framework stops matching its own users.
 */
export function formatSid(raw: unknown): string | null {
    const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) && Buffer.isBuffer(raw[0]) ? raw[0] : null;
    if (buf == null || buf.length < 8)
        return null;

    const revision = buf[0]!;
    const subAuthorityCount = buf[1]!;
    // The identifier authority is a 48-bit BIG-endian value in bytes 2..7.
    let authority = 0;
    for (let i = 2; i < 8; i++)
        authority = authority * 256 + buf[i]!;

    const parts = [`S-${revision}-${authority}`];
    for (let i = 0; i < subAuthorityCount; i++) {
        const offset = 8 + i * 4;
        if (offset + 4 > buf.length)
            break;
        // Sub-authorities are 32-bit LITTLE-endian, and unsigned.
        parts.push(String(buf.readUInt32LE(offset)));
    }

    return parts.join("-");
}

/**
 * Format a binary `objectGUID` as a lower-case uuid. AD stores it in the same mixed-endian layout as a
 * Windows GUID (first three groups little-endian), which is what `Guid.ToString()` prints — so a
 * `roleMapping` entry copied out of a Windows tool matches.
 */
export function formatObjectGuid(raw: unknown): string | null {
    const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) && Buffer.isBuffer(raw[0]) ? raw[0] : null;
    if (buf == null || buf.length < 16)
        return null;

    const hex = (b: number): string => buf[b]!.toString(16).padStart(2, "0");
    return [
        hex(3) + hex(2) + hex(1) + hex(0),
        hex(5) + hex(4),
        hex(7) + hex(6),
        hex(8) + hex(9),
        hex(10) + hex(11) + hex(12) + hex(13) + hex(14) + hex(15),
    ].join("-");
}

function strings(value: unknown): string[] {
    const values = Array.isArray(value) ? value : value == null ? [] : [value];
    return values.map(v => firstString(v)).filter((v): v is string => v != null);
}

function firstString(value: unknown): string | null {
    if (value == null)
        return null;
    if (typeof value === "string")
        return value === "" ? null : value;
    if (Array.isArray(value)) {
        const first = value.find(v => typeof v === "string");
        return first == null || first === "" ? null : first as string;
    }
    if (Buffer.isBuffer(value))
        return value.toString("utf8");
    return String(value);
}
