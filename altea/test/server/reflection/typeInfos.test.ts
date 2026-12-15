import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/server/context.node";
import { ReflectionServer } from "@altea/altea/server/reflectionServer";
import { buildTypeInfos } from "@altea/altea/server/typeInfos";
import { ALTEA_API_VERSION } from "@altea/altea/data/typeInfos";
import { AlbumEntity, AlbumState } from "../../data/music";

// GET /api/reflection/typeInfos: what a client without the compiled classes (altea-cli) needs to know
// about each readable type. Built from the (role-filtered) metadata blob, so these tests build the blob
// offline and filter it by hand the way an auth module would.

function blob() {
    return ReflectionServer.toWire(ReflectionServer.buildMetadata("en"));
}

describe("buildTypeInfos", () => {

    test("says it is altea, and which API version", () => {
        const ti = buildTypeInfos(blob());
        assert.equal(ti.framework, "altea");
        assert.equal(ti.apiVersion, ALTEA_API_VERSION);
    });

    test("types are keyed by CLEAN name, with their kind", () => {
        const { types } = buildTypeInfos(blob());
        assert.equal(types["Album"]?.kind, "Entity");
        assert.equal(types["Album_Song"]?.kind, "Part");
        assert.equal(types["SongEmbedded"]?.kind, "Embedded");
        assert.equal(types["AlbumEntity"], undefined);
    });

    test("fields carry their type: value, enum, polymorphic reference, part collection, embedded", () => {
        const album = buildTypeInfos(blob()).types["Album"]!;
        const f = album.fields!;
        assert.deepEqual(f["name"]?.type, { name: "String" });
        assert.deepEqual(f["year"]?.type, { name: "Number", subType: "int" });
        assert.deepEqual(f["state"]?.type, { name: "AlbumState", isEnum: true });
        assert.deepEqual(f["author"]?.type.implementations, ["Artist", "Band"]);
        assert.deepEqual(f["songs"]?.type, { name: "Album_Song", isCollection: true });
        assert.equal(f["bonusTrack"]?.type.isEmbedded, true);
        assert.equal(f["bonusTrack"]?.type.isNullable, true);
        assert.equal(f["id"], undefined, "reserved fields are not described");
    });

    test("an enum lists its values with the value a query result carries", () => {
        const state = buildTypeInfos(blob()).types["AlbumState"]!;
        assert.equal(state.kind, "Enum");
        assert.deepEqual(state.enumValues?.map(v => [v.name, v.value]), [["New", AlbumState.New], ["Saved", AlbumState.Saved]]);
    });

    test("a type the filtered blob dropped is not described", () => {
        const b = blob();
        delete b.types[AlbumEntity.name];
        assert.equal(buildTypeInfos(b).types["Album"], undefined);
    });

    test("a member whose route says propertyAllowed None is hidden", () => {
        const b = blob();
        (b.types[AlbumEntity.name]!.routes ??= {})["year"] = { propertyAllowed: 0 } as never;
        const f = buildTypeInfos(b).types["Album"]!.fields!;
        assert.equal(f["year"], undefined);
        assert.ok(f["name"] != null);
    });
});
