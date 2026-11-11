import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { CaseEntity } from "@altea/altea-workflow/data/Case";
import { CaseActivityMessage } from "@altea/altea-workflow/data/CaseActivity";
import { Query } from "@altea/altea/server/query";
import { CaseActivityLogic } from "@altea/altea-workflow/server/CaseActivityLogic";

// Signum's public `CaseActivityLogic.CancelledCases(c)`: the activities of the case that Cancel closed — done,
// by a Jump, with the cancel marker (or its translation, which older rows hold) as the decision. DB-free:
// the query is only built.

describe("CaseActivityLogic.cancelledCases", () => {
    test("filters the case's activities closed by Cancel", () => {
        const c = CaseEntity.create({ description: "x" });
        const q = CaseActivityLogic.cancelledCases(c);
        assert.ok(q instanceof Query);
        const where = q.expression.toString();
        assert.match(where, /doneBy/);
        assert.match(where, /doneType/);
        assert.match(where, /doneDecision/);
        assert.ok(where.includes("CanceledCase"), where);
        assert.ok(where.includes(CaseActivityMessage.CanceledCase.niceToString()), where);
    });
});
