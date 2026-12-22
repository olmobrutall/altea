import { test, describe, afterEach } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import "@altea/altea/data/dynamicQuery/tokens/factories"; // register metadata factories → local subtoken gen
import { Entity, ModelEntity } from "@altea/altea/data/entity";
import { entity, format, niceName, unit } from "@altea/altea/data/decorators";
import { reflect, getTypeInfo } from "@altea/altea/data/reflection";
import { Decimal, type int } from "@altea/altea/data/basics";
import type { Lite } from "@altea/altea/data/lite";
import { PropertyRoute } from "@altea/altea/data/propertyRoute";
import { copyMetadataFrom } from "@altea/altea/data/copyMetadataFrom";
import { RootToken } from "@altea/altea/data/dynamicQuery/tokens/rootToken";
import { SubTokensOptionsAll } from "@altea/altea/data/dynamicQuery/tokens/queryToken";

// `@copyMetadataFrom` — a ModelEntity field (a manual query's row column) that mirrors an entity property:
// caption, format, unit and property authorization are the SOURCE's. DB-free: reflection and tokens only.

@entity("Main", "Master")
class CmfOwnerEntity extends Entity {
    @niceName("Owner name")
    name: string;
}

@entity("Main", "Master")
class CmfAssetEntity extends Entity {
    @niceName("Serial")
    serialNumber: string;

    @unit("€")
    @format("N0")
    price: Decimal;

    owner: Lite<CmfOwnerEntity> | null;
}

@reflect
class CmfAssetRowModel extends ModelEntity {
    entity: Lite<CmfAssetEntity>;

    @copyMetadataFrom(CmfAssetEntity, q(a => a.id))
    id: int;

    @copyMetadataFrom(CmfAssetEntity, q(a => a.serialNumber))
    serialNumber: string;

    @copyMetadataFrom(CmfAssetEntity, q(a => a.price))
    price: Decimal;

    // A navigation: the source may be a property PATH.
    @copyMetadataFrom(CmfAssetEntity, q(a => a.owner!.entity.name))
    ownerName: string;

    // No source: keeps its own metadata.
    @niceName("Computed")
    computed: string;
}

const O = SubTokensOptionsAll;
const fieldOf = (name: string) => getTypeInfo(CmfAssetRowModel)!.fields[name]!;
const token = (name: string) => new RootToken(CmfAssetRowModel).subToken(name, O)!;

describe("@copyMetadataFrom", () => {
    afterEach(() => { PropertyRoute.isAllowedCallback = undefined; });

    test("the caption is the source property's, through a navigation too", () => {
        assert.equal(fieldOf("serialNumber").niceToString(), "Serial");
        assert.equal(fieldOf("ownerName").niceToString(), "Owner name");
        assert.equal(fieldOf("computed").niceToString(), "Computed");
    });

    test("a query token formats as its source: @format / @unit, and an entity id as \"D\"", () => {
        assert.equal(token("price").format, "N0");
        assert.equal(token("price").unit, "€");
        assert.equal(token("id").format, "D");
        assert.equal(token("serialNumber").unit, undefined);
    });

    test("a query token is allowed only where its source route is", () => {
        PropertyRoute.isAllowedCallback = r => r.toString().includes("serialNumber") && r.rootType === CmfAssetEntity ? "Denied" : null;
        assert.equal(token("price").isAllowed(), null);
        // `subToken` refuses a token that is not allowed (Signum's SubToken), which is what keeps a
        // request for the column from being parsed on the server.
        assert.throws(() => new RootToken(CmfAssetRowModel).subToken("serialNumber", O), /not allowed/);
        assert.ok(!new RootToken(CmfAssetRowModel).subTokens(O).some(t => t.key == "serialNumber"));
    });

    test("only a ModelEntity field may declare it", () => {
        assert.throws(() => {
            @entity("Main", "Master")
            class CmfWrongEntity extends Entity {
                @copyMetadataFrom(CmfAssetEntity, q(a => a.serialNumber))
                serialNumber: string;
            }
            return CmfWrongEntity;
        }, /only a ModelEntity field/);
    });
});
