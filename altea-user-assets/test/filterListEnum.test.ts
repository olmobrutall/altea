import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import "@altea/altea/server/dynamicQuery/queryLogic";
import "@altea/altea/server/dynamicQuery/tokenExpressions";
import { Entity } from "@altea/altea/data/entity";
import { reflect } from "@altea/altea/data/reflection";
import { registerEnum } from "@altea/altea/data/registration";
import { FilterOperation } from "@altea/altea/data/dynamicQueries";
import { FilterCondition } from "@altea/altea/server/dynamicQuery/requests";
import { QueryFilterUtils } from "@altea/altea-user-assets/server/QueryFilterUtils";
import type { QueryFilterBaseEntity } from "@altea/altea-user-assets/data/Queries";

// A stored filter's value is the member NAME of an enum; the query compares the ORDINAL. A list operation
// (IsIn / IsNotIn) needs that coercion per element, as the single-value operations get it.

enum FleProbeState { New, Opened, InProgress, Done }
registerEnum(FleProbeState);

@reflect
class FleProbeEntity extends Entity {
    state: FleProbeState;
}

const row = (op: FilterOperation, valueString: string): QueryFilterBaseEntity => ({
    rowOrder: 0, indentation: 0, isGroup: false, groupOperation: null,
    token: { tokenString: "State" }, operation: op, valueString,
}) as unknown as QueryFilterBaseEntity;

describe("QueryFilterUtils.toFilterList over an enum token", () => {
    test("EqualTo carries the ordinal", () => {
        const [f] = QueryFilterUtils.toFilterList(FleProbeEntity, [row(FilterOperation.EqualTo, "InProgress")]);
        assert.equal((f as FilterCondition).value, FleProbeState.InProgress);
    });

    test("IsIn carries the ordinal of every member", () => {
        const [f] = QueryFilterUtils.toFilterList(FleProbeEntity, [row(FilterOperation.IsIn, "New|Opened|InProgress")]);
        assert.deepEqual((f as FilterCondition).value, [FleProbeState.New, FleProbeState.Opened, FleProbeState.InProgress]);
    });
});
