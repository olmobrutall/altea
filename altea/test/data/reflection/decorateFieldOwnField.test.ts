import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { getTypeInfo } from "@altea/altea/data/reflection";
import { Entity } from "@altea/altea/data/entity";
import { entity, implementedBy } from "@altea/altea/data/decorators";

// `decorateField` widens the field of the type it is called on. A subclass's TypeInfo is a shallow copy of
// its base's, so widening ONE subclass's inherited field must not reach the base or a sibling (what
// `overrideImplementedBy` did with `getOwnFieldInfo` before it was replaced), while widening the declaring
// base still reaches every subclass sharing its field. Adding to the declared types is spelled out by the
// caller (ExcelAttachmentLogic).

@entity("Main", "Master")
class DfFirst extends Entity { name: string; }

@entity("Main", "Master")
class DfSecond extends Entity { name: string; }

@entity("Main", "Master")
class DfThird extends Entity { name: string; }

abstract class DfBase extends Entity {
    @implementedBy(() => [DfFirst])
    target: Entity | null;
}

@entity("Main", "Master")
class DfLeft extends DfBase { name: string; }

@entity("Main", "Master")
class DfRight extends DfBase { name: string; }

const typesOf = (ctor: Function): unknown[] | null => {
    const impl = getTypeInfo(ctor)!.fields["target"]!.implementations;
    return impl?.kind === "implementedBy" ? impl.types() : null;
};

describe("decorateField", () => {
    test("widening a subclass's inherited field changes that subclass only", () => {
        DfLeft.decorateField(q(e => e.target), implementedBy(() => [DfFirst, DfSecond]));

        assert.deepEqual(typesOf(DfLeft), [DfFirst, DfSecond]);
        assert.deepEqual(typesOf(DfRight), [DfFirst]);
        assert.deepEqual(typesOf(DfBase), [DfFirst]);
    });

    test("adding to the types a field already has", () => {
        const declared = getTypeInfo(DfRight)!.fields["target"]!.implementations;
        const before = declared?.kind === "implementedBy" ? declared.types : () => [];
        DfRight.decorateField(q(e => e.target), implementedBy(() => [...new Set([...before(), DfFirst, DfThird])]));

        assert.deepEqual(typesOf(DfRight), [DfFirst, DfThird]);
        assert.deepEqual(typesOf(DfBase), [DfFirst]);
    });
});
