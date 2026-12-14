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
                const first = await AuthLogic.getOrCreateTrivialMergeRole(MergeStrategy.Union, [a.toLite(), b.toLite()]);
                const second = await AuthLogic.getOrCreateTrivialMergeRole(MergeStrategy.Union, [b.toLite(), a.toLite()]);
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

    test("Union and Intersection merges are different roles, and nest", async () => {
        const stamp = Date.now();
        const make = (n: string) => RoleEntity.create({ name: "AuthTest_" + n + "_" + stamp, mergeStrategy: MergeStrategy.Union, isTrivialMerge: false, description: null, inheritsFrom: [] });
        const a = make("A"), b = make("B"), c = make("C");
        await Transaction.create(async () => { await a.save(); await b.save(); await c.save(); });

        const rollback = new Error("rollback");
        try {
            await Transaction.create(async () => {
                const union = await AuthLogic.getOrCreateTrivialMergeRole(MergeStrategy.Union, [a.toLite(), b.toLite()]);
                const inter = await AuthLogic.getOrCreateTrivialMergeRole(MergeStrategy.Intersection, [a.toLite(), b.toLite()]);
                assert.ok(!union.is(inter), "the strategy is part of the identity");
                assert.ok(inter.toString().includes(" ∩ "), inter.toString());

                const nested = await AuthLogic.getOrCreateTrivialMergeRole(MergeStrategy.Intersection, [union, c.toLite()]);
                const nestedRole = await nested.retrieve();
                assert.deepEqual(nestedRole.inheritsFrom.map(i => i.inheritsFrom.key()).sort(), [union.key(), c.toLite().key()].sort(),
                    "a merge of the other strategy is kept as a parent");
                assert.ok(nestedRole.name.includes("(" + union.toString() + ")"), nestedRole.name);

                const flat = await AuthLogic.getOrCreateTrivialMergeRole(MergeStrategy.Intersection, [inter, c.toLite()]);
                const flatRole = await flat.retrieve();
                assert.equal(flatRole.inheritsFrom.length, 3, "a merge of the same strategy is flattened");
                throw rollback;
            });
        } catch (e) {
            if (e !== rollback)
                throw e;
        } finally {
            await Transaction.create(async () => { await a.delete(); await b.delete(); await c.delete(); });
        }
    });
});
