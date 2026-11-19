import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { Entity, type Type } from "@altea/altea/data/entity";
import { entity, part } from "@altea/altea/data/decorators";
import { registerType } from "@altea/altea/data/reflection";
void registerType; // the transformer registers the local entities below through it
import { StandaloneRetrieval } from "@altea/altea/server/standaloneRetrieval";
import { UnauthorizedAccessException } from "@altea/altea/server/exceptions";
import { AlbumEntity, AlbumEntity_Song } from "../data/album";
import { LabelEntity } from "../data/label";

// The generic entity routes (/api/entity, /api/entityPack, /api/fetchAll, /api/exists) never retrieve a Part on
// its own — whether an owned collection row or (in legacy mode) a row of its own with the Part label: 403, with
// a message that says what to retrieve instead. A SharedPart, like any other entity, may be retrieved.

@part
class ProbePartEntity extends Entity { }

@entity("SharedPart", "Transactional")
class ProbeSharedPartEntity extends Entity { }

const refusedWithMessage = (type: Function) => (e: unknown) => e instanceof UnauthorizedAccessException
    && e.message === `${type.name} is a part and cannot be retrieved on its own: retrieve the entity that holds it.`;

describe("StandaloneRetrieval", () => {

    test("an ordinary entity may be retrieved on its own", () => {
        StandaloneRetrieval.assertAllowed(AlbumEntity as Type<Entity>);
        StandaloneRetrieval.assertAllowed(LabelEntity as Type<Entity>);
    });

    test("a SharedPart may be retrieved on its own", () => {
        StandaloneRetrieval.assertAllowed(ProbeSharedPartEntity as Type<Entity>);
    });

    test("every Part is refused: an owned collection row and a Part of its own", () => {
        assert.throws(() => StandaloneRetrieval.assertAllowed(AlbumEntity_Song as Type<Entity>), refusedWithMessage(AlbumEntity_Song));
        assert.throws(() => StandaloneRetrieval.assertAllowed(ProbePartEntity as Type<Entity>), refusedWithMessage(ProbePartEntity));
    });
});
