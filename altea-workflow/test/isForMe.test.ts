import { test, describe, afterEach } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { Expression } from "@altea/altea/server/linq/expressions";
import { ClassType } from "@altea/altea/server/runtimeTypes";
import type { Quoted } from "quote-transformer/quoted";
import { CaseNotificationEntity } from "@altea/altea-workflow/data/CaseNotification";
import { CaseActivityLogic } from "@altea/altea-workflow/server/CaseActivityLogic";

// Signum's settable `CaseActivityLogic.IsForMe`: every workflow query asks `cn.isForMe()`, and that expands
// to whatever expression is set. DB-free: the expansion happens when the query lambda is converted.

function asQuoted(q: Quoted<(cn: CaseNotificationEntity) => boolean>): Quoted<(cn: CaseNotificationEntity) => boolean> { return q; }

const expandedIsForMe = (): string =>
    Expression.fromQuotedLambda(asQuoted(q(cn => cn.isForMe())), [new ClassType(CaseNotificationEntity)]).body.toString();

describe("CaseActivityLogic.setIsForMe", () => {
    const original = CaseActivityLogic.getIsForMe();
    afterEach(() => CaseActivityLogic.setIsForMe(original));

    test("by default a notification is the current user's", () => {
        assert.match(expandedIsForMe(), /\.user\b/);
    });

    test("an override is what isForMe() expands to", () => {
        CaseActivityLogic.setIsForMe(q(cn => cn.remarks == "deputy"));

        const body = expandedIsForMe();
        assert.match(body, /remarks/);
        assert.doesNotMatch(body, /\.user\b/);
    });

    test("a lambda that was not quoted is refused", () => {
        const plain = ((cn: CaseNotificationEntity) => cn.remarks == "x") as unknown as Quoted<(cn: CaseNotificationEntity) => boolean>;
        assert.throws(() => CaseActivityLogic.setIsForMe(plain), /quoted/);
    });
});
