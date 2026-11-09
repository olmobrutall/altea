import { test, describe, afterEach } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { Serializer, setSerializationAuth } from "@altea/altea/data/serializer";
import { cleanModified } from "@altea/altea/data/changes";
import { ServerReadOnly } from "@altea/altea/data/serverReadOnly";
import { ServerReadOnlyLogic } from "@altea/altea/server/serverReadOnlyLogic";
import { ArtistEntity, Sex } from "../data/music";

// Server-only read-only rules (Signum's IsPropertyReadonly reaching the client as `propsMeta`): evaluated
// asynchronously before the codec runs, written to the wire, read back on the receiving side, and applied by
// the write gate onto the stored original. No database: the rule awaits, but reads nothing.

function makeArtist(id: number, name: string): ArtistEntity {
    const a = ArtistEntity.create({ name, dead: false, sex: Sex.Male, status: null, lastAward: null, friends: [] });
    a.id = id; a.isNew = false; a.rowVersion = 1n;
    cleanModified(a);
    return a;
}

let lockedNames = new Set<string>(["Locked"]);
ServerReadOnlyLogic.register(ArtistEntity, async (a, fi) => {
    await Promise.resolve();
    return fi.name === "name" && lockedNames.has(a.name) ? true : undefined;
});

describe("ServerReadOnlyLogic", () => {

    afterEach(() => {
        setSerializationAuth(undefined);
        lockedNames = new Set(["Locked"]);
    });

    test("an evaluated rule is written to propsMeta, inside an EntityPack-shaped response too", async () => {
        const locked = makeArtist(1, "Locked");
        const free = makeArtist(2, "Free");
        await ServerReadOnlyLogic.evaluate({ entity: locked, canExecute: {}, others: [free] });

        assert.deepEqual([...ServerReadOnly.evaluated(locked) ?? []], ["name"]);
        assert.equal(ServerReadOnly.evaluated(free), undefined);

        assert.deepEqual(JSON.parse(Serializer.stringify(locked)).propsMeta, ["name"]);
        assert.equal(JSON.parse(Serializer.stringify(free)).propsMeta, undefined);
    });

    test("the receiving side keeps the read-only names, not the hidden ones", async () => {
        const locked = makeArtist(1, "Locked");
        await ServerReadOnlyLogic.evaluate(locked);
        const wire = JSON.parse(Serializer.stringify(locked));
        wire.propsMeta.push("!dead");

        const received = Serializer.parse(JSON.stringify(wire)) as ArtistEntity;

        assert.deepEqual([...ServerReadOnly.received(received) ?? []], ["name"]);
        assert.equal(ServerReadOnly.evaluated(received), undefined, "a payload never sets what the server evaluated");
    });

    test("re-evaluation follows the entity's state", async () => {
        const a = makeArtist(1, "Locked");
        await ServerReadOnlyLogic.evaluate(a);
        assert.ok(ServerReadOnly.evaluated(a)?.has("name"));
        lockedNames = new Set();
        await ServerReadOnlyLogic.evaluate(a);
        assert.equal(ServerReadOnly.evaluated(a), undefined);
    });

    test("the write gate keeps the stored value of an evaluated read-only member", async () => {
        const tamper = makeArtist(1, "Locked");
        tamper.name = "Changed";
        tamper.sex = Sex.Female;
        const wire = Serializer.stringify(tamper);

        // The overlay path (a resolved original + a known route) is what an installed auth deserializer takes.
        setSerializationAuth({ getMetadata: () => ArtistEntity, access: () => "writable" });
        const original = makeArtist(1, "Locked");
        await ServerReadOnlyLogic.evaluate(original);
        const result = Serializer.parse(wire, { resolve: () => original }) as ArtistEntity;

        assert.equal(result.name, "Locked");
        assert.equal(result.sex, Sex.Female);
    });
});
