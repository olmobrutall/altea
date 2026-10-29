import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { getTypeInfo } from "@altea/altea/data/reflection";
import { Entity } from "@altea/altea/data/entity";
import { entity, implementedBy, addImplementedBy } from "@altea/altea/data/decorators";

// Two modules that each bring an implementation of a third module's interface widen the same field; the
// second must not drop the first.

@entity("Main", "Master")
class AiFirst extends Entity { name: string; }

@entity("Main", "Master")
class AiSecond extends Entity { name: string; }

@entity("Main", "Master")
class AiThird extends Entity { name: string; }

@entity("Main", "Master")
class AiOwner extends Entity {
    @implementedBy(() => [AiFirst])
    target: Entity | null;

    name: string;
}

describe("addImplementedBy", () => {
    test("adds to the declared implementations, once each", () => {
        addImplementedBy(AiOwner, o => o.target, () => [AiSecond]);
        addImplementedBy(AiOwner, o => o.target, () => [AiSecond, AiThird]);

        const impl = getTypeInfo(AiOwner)!.fields["target"]!.implementations;
        assert.equal(impl?.kind, "implementedBy");
        assert.deepEqual(impl.kind === "implementedBy" ? impl.types() : null, [AiFirst, AiSecond, AiThird]);
    });

    test("refuses a field that is not @implementedBy", () => {
        assert.throws(() => addImplementedBy(AiOwner, o => o.name, () => [AiSecond]), /is not an @implementedBy field/);
    });
});
