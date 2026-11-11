import { test, describe, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { Entity } from "@altea/altea/data/entity";
import { reflect } from "@altea/altea/data/reflection";
import { Lite, LiteImp } from "@altea/altea/data/lite";
import { TypeCaches } from "@altea/altea/server/typeLogic";
import { SymbolCaches } from "@altea/altea/server/symbolLogic";
import { Connector, type ConnectionHandle } from "@altea/altea/server/connection/connector";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { RoleEntity } from "@altea/altea-auth/data/Role";
import { UserAssetsImporter } from "@altea/altea-user-assets/server/UserAssetsImportExport";
import { EntityAction } from "@altea/altea-user-assets/data/UserAssets";

// Signum's lite conflicts: a reference in the file whose entity this database does not have (or has under
// another name) is reported by the preview, and the import writes what the conflict answers — none, for a
// missing one, unless something else was chosen.

@reflect
class LcProbeUserEntity extends Entity {
    name: string;
    toString(): string { return this.name; }
}

@reflect
class LcProbeAssetEntity extends Entity {
    name: string;
    owner: Lite<Entity> | null;
}

const ROUTE = "(LcProbeAsset).owner";

/** The import runs in a transaction; nothing here reaches a database. */
class NullConnector extends Connector {
    constructor() {
        const sb = new SchemaBuilder();
        sb.complete();
        super(sb.schema, true, 128);
    }
    openConnection(): Promise<ConnectionHandle> {
        return Promise.resolve({
            executeQuery: () => Promise.resolve([]),
            executeNonQuery: () => Promise.resolve(0),
            beginTransaction: () => Promise.resolve(),
            commit: () => Promise.resolve(),
            rollback: () => Promise.resolve(),
            saveSavePoint: () => Promise.resolve(),
            rollbackToSavePoint: () => Promise.resolve(),
            bulkInsert: () => Promise.resolve(),
            dispose: () => Promise.resolve(),
        } satisfies ConnectionHandle);
    }
    closeConnection(): Promise<void> { return Promise.resolve(); }
    cleanDatabase(): Promise<void> { return Promise.resolve(); }
}
const connector = new NullConnector();
const importAssets: typeof UserAssetsImporter.importAssets = (xml, model) =>
    Connector.withConnector(connector, () => UserAssetsImporter.importAssets(xml, model));

/** The rows of this fake database: user id → name. */
let users: Map<number, string>;
let roles: Map<string, Lite<RoleEntity>>;
let saved: Map<string, LcProbeAssetEntity>;

UserAssetsImporter.register<LcProbeAssetEntity>({
    elementName: "LcProbeAsset",
    create: () => new LcProbeAssetEntity(),
    load: async guid => saved.get(guid),
    save: async e => { saved.set(String(e.id), e); },
    toXml: () => ({}),
    fromXml: (e, x, ctx) => {
        e.name = String(x["@_Name"]);
        e.owner = x["@_Owner"] != null ? (ctx.parseLite(String(x["@_Owner"]), ROUTE) ?? null) : null;
    },
});

const original = { ...UserAssetsImporter.database };
beforeEach(() => {
    users = new Map([[1, "ana"], [2, "bob"], [5, "carla"]]);
    roles = new Map([["Admin", new LiteImp(70, RoleEntity, "Admin") as Lite<RoleEntity>]]);
    saved = new Map();
    Object.assign(UserAssetsImporter.database, {
        typeCaches: async () => new TypeCaches(new Map(), new Map(), new Map()),
        symbols: async () => new SymbolCaches(new Map()),
        roles: async () => roles,
        toStrings: async (lites: Lite<Entity>[]) => lites.map(l =>
            l.entityType === LcProbeUserEntity ? users.get(Number(l.id)) ?? null : null),
        withSameToString: async (lite: Lite<Entity>) => {
            const found = [...users].filter(([, n]) => n === lite.toString());
            return found.length === 1 ? new LiteImp(found[0][0], LcProbeUserEntity, found[0][1]) : null;
        },
    } satisfies Partial<UserAssetsImporter.ImportDatabase>);
});
afterEach(() => { Object.assign(UserAssetsImporter.database, original); });

const G1 = "00000000-0000-4000-8000-0000000000a1";
const G2 = "00000000-0000-4000-8000-0000000000a2";
const G3 = "00000000-0000-4000-8000-0000000000a3";

function file(...assets: [guid: string, owner: string | null][]): string {
    return `<?xml version="1.0" encoding="utf-8"?>
<Entities>
${assets.map(([g, o]) => `  <LcProbeAsset Guid="${g}" Name="n-${g.slice(-2)}"${o == null ? "" : ` Owner="${o}"`} />`).join("\n")}
</Entities>`;
}

describe("lite conflicts", () => {

    test("the preview reports a missing entity and one under another name, not one that matches", async () => {
        const model = await UserAssetsImporter.preview(file(
            [G1, "LcProbeUser;1;ana"],
            [G2, "LcProbeUser;9;zoe"],
            [G3, "LcProbeUser;2;robert"]));

        const [l1, l2, l3] = model.lines;
        assert.deepEqual(l1.liteConflicts, []);

        assert.equal(l2.liteConflicts.length, 1);
        const missing = l2.liteConflicts[0];
        assert.equal(missing.propertyRoute, ROUTE);
        assert.ok(missing.from.entityType === LcProbeUserEntity && missing.from.id === 9);
        assert.equal(missing.from.toString(), "zoe");
        assert.equal(missing.to, null);

        const renamed = l3.liteConflicts[0];
        assert.ok(renamed.to != null && renamed.to.id === 2);
        assert.equal(renamed.to.toString(), "bob");
    });

    test("the import clears a missing reference and keeps the id of a renamed one", async () => {
        const xml = file([G1, "LcProbeUser;1;ana"], [G2, "LcProbeUser;9;zoe"], [G3, "LcProbeUser;2;robert"]);
        await importAssets(xml, await UserAssetsImporter.preview(xml));

        assert.equal(saved.get(G1)!.owner!.id, 1);
        assert.equal(saved.get(G2)!.owner, null);
        assert.equal(saved.get(G3)!.owner!.id, 2);
    });

    test("the import writes what was chosen for a conflict", async () => {
        const xml = file([G2, "LcProbeUser;9;zoe"]);
        const model = await UserAssetsImporter.preview(xml);
        model.lines[0].liteConflicts[0].to = new LiteImp(5, LcProbeUserEntity, "carla");
        await importAssets(xml, model);

        assert.equal(saved.get(G2)!.owner!.id, 5);
    });

    test("an import without a preview's conflicts writes the file's reference", async () => {
        const xml = file([G2, "LcProbeUser;9;zoe"]);
        const model = await UserAssetsImporter.preview(xml);
        model.lines[0].liteConflicts = [];
        await importAssets(xml, model);

        assert.equal(saved.get(G2)!.owner!.id, 9);
    });

    test("the preview holds the conflict's answer, so an existing asset is compared with it", async () => {
        const xml = file([G2, "LcProbeUser;9;zoe"]);
        await importAssets(xml, await UserAssetsImporter.preview(xml));

        const again = await UserAssetsImporter.preview(xml);
        assert.equal(again.lines[0].liteConflicts.length, 1);
        assert.notEqual(again.lines[0].action, EntityAction.New);
    });

    test("importAll answers each conflict with the entity of the same name, or none", async () => {
        users.set(12, "zoe");
        const lines: string[] = [];
        await Connector.withConnector(connector, () =>
            UserAssetsImporter.importAll(file([G1, "LcProbeUser;9;zoe"], [G2, "LcProbeUser;8;nobody"]), l => lines.push(l)));

        assert.equal(saved.get(G1)!.owner!.id, 12);
        assert.equal(saved.get(G2)!.owner, null);
        assert.ok(lines.includes(" LiteConflict: LcProbeUser;9;zoe -> LcProbeUser;12;zoe"), lines.join("\n"));
        assert.ok(lines.includes(" LiteConflict: LcProbeUser;8;nobody -> Not found"), lines.join("\n"));
    });

    test("solveAllConflicts answers by name", async () => {
        users.set(12, "zoe");
        const model = await UserAssetsImporter.preview(file([G1, "LcProbeUser;9;zoe"]));
        await UserAssetsImporter.solveAllConflicts(model);
        assert.equal(model.lines[0].liteConflicts[0].to!.id, 12);
    });

    test("a role is found by its name: another id is a conflict, an unknown name one with no answer", async () => {
        const model = await UserAssetsImporter.preview(file([G1, "Role;3;Admin"], [G2, "Role;4;Ghost"], [G3, "Role;70;Admin"]));

        const [other, unknown] = [model.lines[0].liteConflicts[0], model.lines[1].liteConflicts[0]];
        assert.equal(other.to!.id, 70);
        assert.equal(unknown.to, null);
        assert.deepEqual(model.lines[2].liteConflicts, []);
    });

    test("a key written without a name is not compared by name", async () => {
        const model = await UserAssetsImporter.preview(file([G1, "LcProbeUser;1"], [G2, "LcProbeUser;9"]));
        assert.deepEqual(model.lines[0].liteConflicts, []);
        assert.equal(model.lines[1].liteConflicts[0].to, null);
    });
});
