import { describe, test, beforeAll } from "vitest";
import assert from "node:assert/strict";
import { Serializer, resolveSerializationAuthContext } from "@altea/altea/data/serializer";
import { TypeLogic } from "@altea/altea/server/typeLogic";
import { OperationLogic } from "@altea/altea/server/operationLogic";
import { toInt } from "@altea/altea/data/basics";
import { TypeAuthLogic } from "@altea/altea-auth/server/TypeAuthLogic";
import { QueryAuthLogic } from "@altea/altea-auth/server/QueryAuthLogic";
import { TypeAllowedBasic } from "@altea/altea-auth/data/Rules";
import type { PrimaryKey } from "@altea/altea/data/entity";
import type { RoleEntity } from "@altea/altea-auth/data/Role";
import { SampleEntity, SampleOperation, SampleListRowModel } from "../data/sample";
import { start, hasDb, asRole, role, Roles } from "./setup";

// Server-side authorization tests, run against the seeded role/rule fixture (see setup.ts). Each case
// `asRole(...)`s to set the current role, then calls the engine directly (no HTTP). Covers: default-allowed
// (merge-strategy roots), the type dimension, operation + inheritance/auto-propagate, row-level type
// conditions (per-instance), and property hide/read-only/coerce (through the real serializer gate).

describe.skipIf(hasDb ? false : "set ALTEA_AUTH_TEST_DB (and run gen) to enable")("AuthRules", () => {

    let superR: RoleEntity, base: RoleEntity, sales: RoleEntity, manager: RoleEntity, restricted: RoleEntity;
    let autoUpgrade: RoleEntity;
    let typeId: PrimaryKey;

    beforeAll(async () => {
        await start();
        [superR, base, sales, manager, restricted, autoUpgrade] = await Promise.all([
            role(Roles.Super), role(Roles.Base), role(Roles.Sales), role(Roles.Manager), role(Roles.Restricted),
            role(Roles.AutoUpgrade),
        ]);
        typeId = (await TypeLogic.caches()).typeToId(SampleEntity);
    });

    // A concrete SampleEntity (existing id, so the read-gate treats it as a root).
    function sample(confidential: boolean, secret = "top"): SampleEntity {
        const e = SampleEntity.create({ name: "S", secret, confidential, value: toInt(1) });
        e.id = toInt(1); e.isNew = false;
        return e;
    }
    const canRead = (): Promise<boolean> => TypeAuthLogic.isAllowedForType(typeId, TypeAllowedBasic.Read, true);
    const canWrite = (): Promise<boolean> => TypeAuthLogic.isAllowedForType(typeId, TypeAllowedBasic.Write, true);

    describe("role defaults (merge-strategy roots)", () => {
        test("Intersection root ⇒ default-allowed: Super sees everything with no rule", async () => {
            assert.equal(await asRole(superR, canWrite), true);
        });
        test("Union root ⇒ deny-by-default: Base sees nothing with no rule", async () => {
            assert.equal(await asRole(base, canRead), false);
        });
    });

    describe("type dimension", () => {
        test("Sales: Read yes, Write no", async () => {
            assert.equal(await asRole(sales, canRead), true);
            assert.equal(await asRole(sales, canWrite), false);
        });
        test("Manager: Write yes (overrides the inherited Read)", async () => {
            assert.equal(await asRole(manager, canWrite), true);
        });
    });

    describe("operation dimension + inheritance (auto-propagate)", () => {
        const canSave = (): Promise<boolean> =>
            OperationLogic.isOperationAllowed(SampleOperation.Save, SampleEntity, false, sample(false));
        test("Sales: Save allowed (explicit rule)", async () => {
            assert.equal(await asRole(sales, canSave), true);
        });
        test("Base: Save denied (no rule, deny-by-default)", async () => {
            assert.equal(await asRole(base, canSave), false);
        });
        test("Manager: Save allowed via INHERITANCE from Sales (no explicit Manager rule)", async () => {
            assert.equal(await asRole(manager, canSave), true);
        });

        // Signum's automatic upgrade: with AutomaticUpgradeOfOperations, an operation with no rule follows
        // its type (Save needs Write), up to its MaxAutomaticUpgrade (Delete's is None).
        const canDelete = (): Promise<boolean> =>
            OperationLogic.isOperationAllowed(SampleOperation.Delete, SampleEntity, false, sample(false));
        test("OpUpgrade: Save follows the type's Write; Delete is capped at None", async () => {
            const r = await role(Roles.OpUpgrade);
            assert.equal(await asRole(r, canSave), true);
            assert.equal(await asRole(r, canDelete), false);
        });
        test("OpUpgradeChild: the upgrade happens in the merge over Base's None", async () => {
            const r = await role(Roles.OpUpgradeChild);
            assert.equal(await asRole(r, canSave), true);
            assert.equal(await asRole(r, canDelete), false);
        });
        test("Sales: no permission, so Delete (no rule) stays None although its type is readable", async () => {
            assert.equal(await asRole(sales, canDelete), false);
        });
    });

    describe("query dimension: the automatic upgrade", () => {
        const canQuery = (): Promise<boolean> => QueryAuthLogic.isQueryAllowed(SampleEntity, false);
        test("OpUpgrade / OpUpgradeChild (AutomaticUpgradeOfQueries): the Sample query follows its readable type", async () => {
            assert.equal(await asRole(await role(Roles.OpUpgrade), canQuery), true);
            assert.equal(await asRole(await role(Roles.OpUpgradeChild), canQuery), true);
        });
        test("Sales: no permission, so the query (no rule) is None although its type is readable", async () => {
            assert.equal(await asRole(sales, canQuery), false);
        });

        // Signum's QueryCache.GetDefault reads the query's ENTITY implementations, not its row type: a row-model
        // query (Inbox) follows the type of its Entity column. The row type has no table, so it used to be None.
        const canQueryRows = (): Promise<boolean> => QueryAuthLogic.isQueryAllowed(SampleListRowModel, false);
        test("OpUpgrade / OpUpgradeChild: a row-model query follows the readability of its Entity column's type", async () => {
            assert.equal(await asRole(await role(Roles.OpUpgrade), canQueryRows), true);
            assert.equal(await asRole(await role(Roles.OpUpgradeChild), canQueryRows), true);
        });
        test("Sales: no permission, so the row-model query is None too", async () => {
            assert.equal(await asRole(sales, canQueryRows), false);
        });
    });

    describe("row-level type conditions (per instance)", () => {
        const canReadInstance = (e: SampleEntity): Promise<boolean> =>
            TypeAuthLogic.isAllowedFor(e, TypeAllowedBasic.Read, true);
        test("Restricted (fallback None, [Public] → Read): can read a Public row", async () => {
            assert.equal(await asRole(restricted, () => canReadInstance(sample(false))), true);
        });
        test("Restricted: CANNOT read a Confidential row (fallback None applies)", async () => {
            assert.equal(await asRole(restricted, () => canReadInstance(sample(true))), false);
        });
    });

    describe("property dimension (hide / read-only / coerce), through the serializer", () => {
        // The serializer is sync; resolve the immutable auth snapshot first (what the webApi wrapper does in
        // production via resolveSerializationAuthContext) and pass it as authContext, so access reads the
        // captured rules synchronously.
        const ser = async (e: SampleEntity): Promise<Record<string, unknown>> => {
            const authContext = await resolveSerializationAuthContext();
            return JSON.parse(Serializer.stringify(e, { authContext })) as Record<string, unknown>;
        };

        // The two halves of the AutomaticUpgradeOfProperties gate. A property with an explicit rule is
        // unaffected by it either way; what the permission decides is what an UN-RULED one falls back to.
        test("Sales (no auto-upgrade): `secret` (None) is hidden, and so is `name` (no rule at all)", async () => {
            const o = await asRole(sales, async () => ser(sample(false)));
            assert.equal(o.secret, undefined, "None property is omitted from the wire");
            assert.ok(Array.isArray(o.propsMeta));
            assert.ok((o.propsMeta as string[]).includes("!secret"), "propsMeta marks `secret` hidden");
            // Sales lacks BasicPermission.AutomaticUpgradeOfProperties, so a property carrying no rule
            // defaults to None rather than following the type's Read — hidden, not read-only.
            assert.equal(o.name, undefined, "an un-ruled property is omitted too");
            assert.ok((o.propsMeta as string[]).includes("!name"), "propsMeta marks `name` hidden");
        });

        test("AutoUpgrade (granted): `name` (no rule) follows the type's Read ⇒ read-only", async () => {
            const o = await asRole(autoUpgrade, async () => ser(sample(false)));
            assert.equal(o.name, "S", "a read-only property is still written");
            assert.ok((o.propsMeta as string[]).includes("name"), "propsMeta marks `name` read-only");
            // …but `value` has a MaxAutomaticUpgrade of None: without a rule of its own it stays hidden.
            assert.equal(o.value, undefined, "a property capped at None is omitted");
            assert.ok((o.propsMeta as string[]).includes("!value"), "propsMeta marks `value` hidden");
        });
        test("Manager: `secret` (Read) is read-only (written + flagged); `name` (type Write) is writable", async () => {
            const o = await asRole(manager, async () => ser(sample(false)));
            assert.equal(o.secret, "top", "Read property is still written");
            assert.ok((o.propsMeta as string[] | undefined)?.includes("secret"), "propsMeta marks `secret` read-only");
            assert.ok(!((o.propsMeta as string[] | undefined)?.includes("name")), "`name` is writable (not in propsMeta)");
        });
    });
});
