import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { WindowsDirectory } from "@altea/altea-auth-windowsad/server/WindowsDirectory";

// The shape ldapts hands back: a single value as a string, a multi-valued attribute as an array.

describe("A directory entry as a DirectoryUser", () => {

    test("manager, department and the direct groups", () => {
        const u = WindowsDirectory.toDirectoryUser({
            dn: "CN=Ann,OU=Staff,DC=corp,DC=local",
            sAMAccountName: "ann",
            manager: "CN=Bob,OU=Staff,DC=corp,DC=local",
            department: "Sales",
            memberOf: ["CN=Readers,DC=corp,DC=local", "CN=Writers,DC=corp,DC=local"],
        });
        assert.equal(u.manager, "CN=Bob,OU=Staff,DC=corp,DC=local");
        assert.equal(u.department, "Sales");
        assert.deepEqual(u.memberOf, ["CN=Readers,DC=corp,DC=local", "CN=Writers,DC=corp,DC=local"]);
        assert.deepEqual(u.attributes, {});
    });

    test("one group is still a list, none is an empty one", () => {
        assert.deepEqual(WindowsDirectory.toDirectoryUser({ dn: "x", memberOf: "CN=Readers,DC=corp,DC=local" }).memberOf,
            ["CN=Readers,DC=corp,DC=local"]);
        assert.deepEqual(WindowsDirectory.toDirectoryUser({ dn: "x" }).memberOf, []);
    });

    test("an application's extra attributes", () => {
        WindowsDirectory.extraUserAttributes.push("extensionAttribute5");
        try {
            const u = WindowsDirectory.toDirectoryUser({ dn: "x", extensionAttribute5: "4711", extensionAttribute6: "no" });
            assert.deepEqual(u.attributes, { extensionAttribute5: ["4711"] });
            assert.deepEqual(WindowsDirectory.toDirectoryUser({ dn: "x" }).attributes, {});
        } finally {
            WindowsDirectory.extraUserAttributes.length = 0;
        }
    });
});

// ---- group walks against an in-memory directory ------------------------------------------------------------

type FakeEntry = { objectClass: string[]; sAMAccountName?: string; member?: string[]; memberOf?: string[]; sid?: string; primaryGroupID?: string; cn?: string };

/** SID string → the binary layout AD returns. */
function sidBytes(sid: string): Buffer {
    const [, rev, auth, ...subs] = sid.split("-");
    const buf = Buffer.alloc(8 + subs.length * 4);
    buf[0] = Number(rev);
    buf[1] = subs.length;
    buf.writeUIntBE(Number(auth), 2, 6);
    subs.forEach((s, i) => buf.writeUInt32LE(Number(s), 8 + i * 4));
    return buf;
}

/** Answers just the searches `WindowsDirectory` sends; ranged attributes come back two values at a time. */
function fakeClient(dir: Record<string, FakeEntry>): { client: any; searches: string[] } {
    const searches: string[] = [];
    const view = (dn: string, e: FakeEntry) => ({
        dn, objectClass: e.objectClass, sAMAccountName: e.sAMAccountName, cn: e.cn,
        primaryGroupID: e.primaryGroupID, objectSid: e.sid == null ? undefined : sidBytes(e.sid),
    });
    const client = {
        async search(base: string, opts: { scope?: string; filter: string; attributes: string[] }) {
            searches.push(opts.filter);
            if (opts.scope === "base") {
                const e = dir[base];
                if (e == null) return { searchEntries: [] };
                const ranged = opts.attributes[0]!.match(/^(\w+);range=(\d+)-\*$/);
                if (ranged == null) return { searchEntries: [view(base, e)] };
                const all = (e as any)[ranged[1]!] as string[] | undefined ?? [];
                const start = Number(ranged[2]);
                if (all.length === 0) return { searchEntries: [{ dn: base }] };
                const last = start + 2 >= all.length;
                const key = `${ranged[1]};range=${start}-${last ? "*" : start + 1}`;
                return { searchEntries: [{ dn: base, [key]: all.slice(start, start + 2) }] };
            }
            const pg = opts.filter.match(/primaryGroupID=(\d+)/)?.[1];
            if (pg != null)
                return { searchEntries: Object.entries(dir).filter(([, e]) => e.primaryGroupID === pg).map(([dn, e]) => view(dn, e)) };
            const dns = [...opts.filter.matchAll(/\(distinguishedName=([^)]*)\)/g)].map(m => m[1]!);
            const sids = [...opts.filter.matchAll(/\(objectSid=([^)]*)\)/g)].map(m => m[1]!);
            const wantsGroupOnly = opts.filter.startsWith("(&(objectCategory=group)");
            return {
                searchEntries: Object.entries(dir)
                    .filter(([dn, e]) => dns.includes(dn) || (e.sid != null && sids.includes(e.sid)))
                    .filter(([, e]) => !wantsGroupOnly || e.objectClass.includes("group"))
                    .filter(([, e]) => e.objectClass.includes("group") || e.objectClass.includes("user"))
                    .map(([dn, e]) => view(dn, e)),
            };
        },
    };
    return { client, searches };
}

const domain = "S-1-5-21-10-20-30";
const directory: Record<string, FakeEntry> = {
    "CN=WF,DC=c": { objectClass: ["top", "group"], cn: "WF", sid: `${domain}-1100`, member: ["CN=Ann,DC=c", "CN=Sub,DC=c", "CN=Bob,DC=c", "CN=Contact,DC=c"] },
    "CN=Sub,DC=c": { objectClass: ["top", "group"], cn: "Sub", sid: `${domain}-1101`, member: ["CN=Cid,DC=c", "CN=WF,DC=c"] },
    "CN=Domain Users,DC=c": { objectClass: ["top", "group"], cn: "Domain Users", sid: `${domain}-513` },
    "CN=Ann,DC=c": { objectClass: ["top", "user"], sAMAccountName: "ann", sid: `${domain}-2001`, primaryGroupID: "513", memberOf: ["CN=WF,DC=c"] },
    "CN=Bob,DC=c": { objectClass: ["top", "user"], sAMAccountName: "bob", sid: `${domain}-2002`, primaryGroupID: "513" },
    "CN=Cid,DC=c": { objectClass: ["top", "user"], sAMAccountName: "cid", sid: `${domain}-2003`, primaryGroupID: "513", memberOf: ["CN=Sub,DC=c"] },
    "CN=Dan,DC=c": { objectClass: ["top", "user"], sAMAccountName: "dan", sid: `${domain}-2004`, primaryGroupID: "1100" },
    "CN=Contact,DC=c": { objectClass: ["top", "contact"] },
};

describe("Group walks (GetMembers(true) / ranged values)", () => {

    test("ranged values are followed to the last chunk", async () => {
        const { client } = fakeClient(directory);
        assert.deepEqual(await WindowsDirectory.readAllValues(client, "CN=WF,DC=c", "member"),
            ["CN=Ann,DC=c", "CN=Sub,DC=c", "CN=Bob,DC=c", "CN=Contact,DC=c"]);
        assert.deepEqual(await WindowsDirectory.readAllValues(client, "CN=Bob,DC=c", "memberOf"), []);
    });

    test("nested users and primary-group users, a cycle terminates, non-users are skipped", async () => {
        const { client, searches } = fakeClient(directory);
        const members = await WindowsDirectory.getGroupMembers(client, "DC=c", "CN=WF,DC=c");
        assert.deepEqual(members.map(m => m.sAMAccountName).sort(), ["ann", "bob", "cid", "dan"]);
        assert.ok(searches.every(f => !f.includes("1.2.840.113556.1.4.1941")), "no in-chain matching rule");
    });
});
