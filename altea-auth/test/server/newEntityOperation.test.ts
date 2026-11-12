import { describe, test, beforeAll } from "vitest";
import assert from "node:assert/strict";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { OperationLogic } from "@altea/altea/server/operationLogic";
import { TypeLogic } from "@altea/altea/server/typeLogic";
import { toInt } from "@altea/altea/data/basics";
import { cleanTypeName } from "@altea/altea/data/registration";
import { TypeEntity } from "@altea/altea/data/typeEntity";
import { OperationSymbol } from "@altea/altea/data/operations";
import { OperationAuthLogic } from "@altea/altea-auth/server/OperationAuthLogic";
import {
    OperationAllowed, RuleOperationEntity, RuleOperationConditionEntity, RuleOperationConditionEntity_Condition,
    TypeConditionSymbol,
} from "@altea/altea-auth/data/Rules";
import { SampleEntity, SampleOperation, SampleTypeCondition } from "../data/sample";
import { start, hasDb, asRole, role, Roles } from "./setup";

// Signum's OperationAuthLogic: `if (entity == null || entity.IsNew) return oa.Max()` — the type conditions are not
// evaluated against an entity that is not saved yet (a DB-only condition has no row to ask about); the operation
// gets the most permissive value any condition grants. Evaluating them threw instead, so registering a new case
// activity under a role whose operation rules carry a DB-only condition failed.
describe.skipIf(hasDb ? false : "set ALTEA_AUTH_TEST_DB (and run gen) to enable")("Operation rules on a NEW entity", () => {

    beforeAll(() => start());

    test("a new entity gets the most permissive value; a saved one is still evaluated", async () => {
        await Transaction.noCommit(async () => {
            const restricted = await role(Roles.Restricted);
            const typeLite = TypeEntity.newLite((await TypeLogic.caches()).typeToId(SampleEntity), cleanTypeName(SampleEntity));

            // Delete: None, but [HighValue] (DB-only: no in-memory predicate) → Allow.
            await RuleOperationEntity.create({
                role: restricted.toLite(),
                operation: OperationSymbol.newLite(SampleOperation.Delete.id, SampleOperation.Delete.key),
                type: typeLite,
                fallback: OperationAllowed.None,
                conditionRules: [RuleOperationConditionEntity.create({
                    allowed: OperationAllowed.Allow,
                    conditions: [RuleOperationConditionEntity_Condition.create({
                        symbol: TypeConditionSymbol.newLite(SampleTypeCondition.HighValue.id, SampleTypeCondition.HighValue.key),
                    })],
                })],
            }).save();
            OperationAuthLogic.invalidate();

            const fresh = SampleEntity.create({ name: "new", secret: "s", value: toInt(0) });
            assert.equal(await asRole(restricted, () =>
                OperationLogic.isOperationAllowed(SampleOperation.Delete, SampleEntity, false, fresh)), true,
                "new entity: the max over the fallback and the [HighValue] rule");

            const hi = await SampleEntity.create({ name: "hi", secret: "s", value: toInt(5) }).save();
            const lo = await SampleEntity.create({ name: "lo", secret: "s", value: toInt(0) }).save();
            assert.equal(await asRole(restricted, () => OperationLogic.isOperationAllowed(SampleOperation.Delete, SampleEntity, false, hi)), true,
                "saved, value 5 > 0: [HighValue] holds");
            assert.equal(await asRole(restricted, () => OperationLogic.isOperationAllowed(SampleOperation.Delete, SampleEntity, false, lo)), false,
                "saved, value 0: the fallback None");
        });
        OperationAuthLogic.invalidate();
    });
});
