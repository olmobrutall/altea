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
