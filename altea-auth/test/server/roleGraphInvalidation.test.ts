import { describe, test, beforeAll, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { MergeStrategy, RoleEntity } from "@altea/altea-auth/data/Role";
import { AuthLogic } from "@altea/altea-auth/server/AuthLogic";
import { start, hasDb } from "./setup";

// A role saved inside a transaction is in the role graph once that transaction COMMITS. The graph is a
// global lazy that reloads from committed state; reset only as the write happened, a reload before the
// commit cached the graph WITHOUT the new role until the process restarted (a terminal's CreateRoles
// followed by ImportAuthRules failed with "roles … not found on the database").
//
// This one COMMITS (it is about the commit), so it deletes its role again.

describe.skipIf(hasDb ? false : "set ALTEA_AUTH_TEST_DB (and run gen) to enable")("role graph invalidation", () => {

    beforeAll(async () => { await start(); });

    test("a role saved in a transaction is in the graph after the commit", async () => {
        const name = "AuthTest_Committed_" + Date.now();
        let role!: RoleEntity;
        await Transaction.create(async () => {
            role = RoleEntity.create({ name, mergeStrategy: MergeStrategy.Union, isTrivialMerge: false, description: null, inheritsFrom: [] });
            await role.save();
        });

        try {
            const graph = await AuthLogic.roleGraph();
            assert.ok([...graph.rolesByKey.values()].some(r => r.name === name), "the committed role is in the graph");
        } finally {
            await Transaction.create(async () => { await role.delete(); });
        }

        const after = await AuthLogic.roleGraph();
        assert.ok(![...after.rolesByKey.values()].some(r => r.name === name), "the deleted role left the graph");
    });

    // A sync assigns the same role combination to several users in ONE transaction: the second request for
    // the merge role must find the one the first created (not yet committed, so not in the graph) instead of
    // inserting a duplicate into UIX_Role_Name.
    test("the same trivial merge twice in one transaction is one role", async () => {
        // Production semantics: the graph reloads from COMMITTED state (setup turns on read-your-writes for
        // the other suites, which would hide exactly this bug).
        const connector = await start();
        const readUncommitted = connector.schema.globalLazyReadUncommitted;
        connector.schema.globalLazyReadUncommitted = false;
        AuthLogic.invalidateRoles();
        onTestFinished(() => { connector.schema.globalLazyReadUncommitted = readUncommitted; AuthLogic.invalidateRoles(); });

        const stamp = Date.now();
        const a = RoleEntity.create({ name: "AuthTest_MergeA_" + stamp, mergeStrategy: MergeStrategy.Union, isTrivialMerge: false, description: null, inheritsFrom: [] });
        const b = RoleEntity.create({ name: "AuthTest_MergeB_" + stamp, mergeStrategy: MergeStrategy.Union, isTrivialMerge: false, description: null, inheritsFrom: [] });
        await Transaction.create(async () => { await a.save(); await b.save(); });

        const rollback = new Error("rollback");
        try {
            await Transaction.create(async () => {
                const first = await AuthLogic.getOrCreateTrivialMergeRole([a.toLite(), b.toLite()]);
                const second = await AuthLogic.getOrCreateTrivialMergeRole([b.toLite(), a.toLite()]);
                assert.ok(first.is(second), "the second call reuses the merge role created in this transaction");
                throw rollback;
            });
        } catch (e) {
            if (e !== rollback)
                throw e;
        } finally {
            await Transaction.create(async () => { await a.delete(); await b.delete(); });
        }
    });
});
