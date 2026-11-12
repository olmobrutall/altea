import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { legacyClassName } from "@altea/altea-templating/server/ValueProviders";

// Signum's EmailModelLogic / WordModelLogic `GetXModelEntity(className)` also match the model type's FullName: XMLs
// exported before models were keyed by class name write the full .NET name, which BPMPortal's EMailTemplates do.
describe("legacyClassName", () => {
    test("a full name's last segment", () => {
        assert.equal(legacyClassName("BPMPortal.Invest.InvestStatusChangedEmailModel"), "InvestStatusChangedEmailModel");
    });

    test("a nested class (`+`)", () => {
        assert.equal(legacyClassName("BPMPortal.EmployeeChange.TeamChangeLogic+TaskTeamChangeEmailModel"), "TaskTeamChangeEmailModel");
    });

    test("a plain class name is itself", () => {
        assert.equal(legacyClassName("ResetPasswordRequestEmail"), "ResetPasswordRequestEmail");
    });
});
