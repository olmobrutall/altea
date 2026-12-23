import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { Entity } from "@altea/altea/data/entity";
import { reflect } from "@altea/altea/data/reflection";
import { UserAssetsImporter } from "@altea/altea-user-assets/server/UserAssetsImportExport";
import type { IUserAssetEntity } from "@altea/altea-user-assets/data/UserAssets";

// The one-file export writes the assets in Signum's order: its `Include` serializes a referenced asset on
// the spot, so an asset comes after the ones it references, in the order it references them — never sorted.

@reflect
class EoProbeMenuEntity extends Entity {
    name: string;
    items: Entity[] = [];
    toString(): string { return this.name; }
}

@reflect
class EoProbeQueryEntity extends Entity {
    name: string;
    toString(): string { return this.name; }
}

UserAssetsImporter.register<EoProbeMenuEntity & IUserAssetEntity>({
    elementName: "EoProbeMenu",
    create: () => new EoProbeMenuEntity() as EoProbeMenuEntity & IUserAssetEntity,
    load: async () => undefined,
    save: async () => { },
    toXml: (e, ctx) => ({ "@_Name": e.name, Item: e.items.map(i => ({ "@_Content": ctx.include(i as unknown as IUserAssetEntity) })) }),
    fromXml: () => { },
});

UserAssetsImporter.register<EoProbeQueryEntity & IUserAssetEntity>({
    elementName: "EoProbeQuery",
    create: () => new EoProbeQueryEntity() as EoProbeQueryEntity & IUserAssetEntity,
    load: async () => undefined,
    save: async () => { },
    toXml: e => ({ "@_Name": e.name }),
    fromXml: () => { },
});

function menu(id: string, name: string, ...items: Entity[]): EoProbeMenuEntity {
    const m = new EoProbeMenuEntity();
    m.id = id; m.name = name; m.items = items;
    return m;
}

function query(id: string, name: string): EoProbeQueryEntity {
    const q = new EoProbeQueryEntity();
    q.id = id; q.name = name;
    return q;
}

describe("the one-file export", () => {
    test("writes an asset after the ones it references, in reference order, with the Guid first", async () => {
        // Guids chosen so that sorting them would give another order.
        const late = query("ffffffff-0000-4000-8000-000000000001", "late");
        const early = query("00000000-0000-4000-8000-000000000002", "early");
        const inner = menu("99999999-0000-4000-8000-000000000003", "inner", early);
        const root = menu("11111111-0000-4000-8000-000000000004", "root", late, inner, early);

        const xml = await UserAssetsImporter.toXml([root as unknown as IUserAssetEntity]);

        const written = [...xml.matchAll(/^  <(\w+) (\w+)="[^"]*" Name="(\w+)"/gm)].map(m => `${m[1]} ${m[2]} ${m[3]}`);
        assert.deepEqual(written, [
            "EoProbeQuery Guid late",
            "EoProbeQuery Guid early",
            "EoProbeMenu Guid inner",
            "EoProbeMenu Guid root",
        ]);
        assert.ok(xml.startsWith("<Entities>\n") && xml.endsWith("</Entities>\n"));
    });
});
