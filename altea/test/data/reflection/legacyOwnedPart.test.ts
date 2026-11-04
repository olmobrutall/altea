import { test, describe, afterEach } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { PropertyRoute, isOwnedPart, isPartType, setLegacyPropertyPaths } from "@altea/altea/data/propertyRoute";
import { Entity } from "@altea/altea/data/entity";
import { reflect } from "@altea/altea/data/reflection";
import { backReference, legacyTableName, part, valueField } from "@altea/altea/data/decorators";
import type { Lite } from "@altea/altea/data/lite";

// LEGACY MODE: Signum's `EntityKind.Part` is a label on a real entity (own table, own routes, own rules),
// while an altea `@part` is owned by one entity. Only a part that stands in for a Signum MList TABLE stays
// owned in legacy mode — see isOwnedPart. DB-free: pure reflection, like propertyRoute.test.ts.

// A Signum Part ENTITY (BPMPortal's AssetEntity): no back reference, held BY VALUE from several places.
@part
class LegacyAssetEntity extends Entity {
    serialNumber: string;
}

// A Signum MList row: `[PreserveOrder] MList<AssetEntity> Assets` on the owner.
@part
class LegacyDispatchEntity_Asset extends Entity {
    @backReference
    dispatch: Lite<LegacyDispatchEntity>;

    @valueField
    asset: LegacyAssetEntity;
}

// A Signum virtual-MList child (BPMPortal's InvestPositionEntity): a back reference, but its own table.
@part
@legacyTableName({ wasVirtualMList: true })
class LegacyDispatchEntity_Note extends Entity {
    @backReference
    dispatch: Lite<LegacyDispatchEntity>;

    text: string;
}

@reflect
class LegacyDispatchEntity extends Entity {
    assets: LegacyDispatchEntity_Asset[];
    notes: LegacyDispatchEntity_Note[];
    main: LegacyAssetEntity | null;
}

const paths = (t: typeof LegacyDispatchEntity | typeof LegacyAssetEntity | typeof LegacyDispatchEntity_Note) =>
    PropertyRoute.generateRoutes(t).map(r => r.propertyString());

describe("isOwnedPart — legacy mode", () => {
    afterEach(() => setLegacyPropertyPaths(false));

    test("outside legacy mode every @part is owned", () => {
        for (const t of [LegacyAssetEntity, LegacyDispatchEntity_Asset, LegacyDispatchEntity_Note])
            assert.equal(isOwnedPart(t), true, t.name);
    });

    test("in legacy mode only an MList row is owned; the kind is still Part", () => {
        setLegacyPropertyPaths(true);
        assert.equal(isOwnedPart(LegacyDispatchEntity_Asset), true);
        assert.equal(isOwnedPart(LegacyAssetEntity), false);
        assert.equal(isOwnedPart(LegacyDispatchEntity_Note), false);
        assert.equal(isOwnedPart(LegacyDispatchEntity), false);
        for (const t of [LegacyAssetEntity, LegacyDispatchEntity_Asset, LegacyDispatchEntity_Note])
            assert.equal(isPartType(t), true, t.name);
    });

    test("a Signum Part entity owns its routes, and a referencing owner re-roots at it", () => {
        setLegacyPropertyPaths(true);
        assert.deepEqual(paths(LegacyAssetEntity).filter(p => p == "SerialNumber"), ["SerialNumber"]);
        assert.deepEqual(paths(LegacyDispatchEntity_Note).filter(p => p == "Text"), ["Text"]);

        const owner = paths(LegacyDispatchEntity);
        assert.ok(owner.includes("Main"), owner.join(", "));
        assert.ok(!owner.some(p => p.startsWith("Main.")), owner.join(", "));
        assert.ok(!owner.some(p => p.startsWith("Notes/")), owner.join(", "));
        // The MList row still continues the owner's route: its value field IS the element (Signum's
        // `Assets/`), and the walk stops there because the element is a Signum entity.
        assert.ok(owner.includes("Assets/"), owner.join(", "));
        assert.ok(!owner.some(p => p.startsWith("Assets/") && p != "Assets/"), owner.join(", "));

        const main = PropertyRoute.parse(LegacyDispatchEntity, "Main.SerialNumber");
        assert.equal(main.rootType, LegacyAssetEntity);
        assert.equal(main.propertyString(), "SerialNumber");
        assert.doesNotThrow(() => PropertyRoute.root(LegacyAssetEntity).assertNotPartRoot());
    });

    test("outside legacy mode the same part is a continuation of its owner", () => {
        assert.deepEqual(paths(LegacyAssetEntity), []);
        assert.ok(paths(LegacyDispatchEntity).includes("main.serialNumber"));
        // (Not asserted: `PropertyRoute.root` refusing the part. Roots are cached per type, and the legacy
        // test above built this one; an application never switches mode at run time.)
    });
});
