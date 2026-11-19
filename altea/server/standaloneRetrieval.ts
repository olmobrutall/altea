import type { Entity, Type } from "../data/entity";
import { isPartType } from "../data/propertyRoute";
import { UnauthorizedAccessException } from "./exceptions";

// The GENERIC entity routes (`/api/entity`, `/api/entityPack`, `/api/fetchAll`, `/api/exists`) never retrieve a
// Part on its own. A Part is reached through the entity that holds it — the client carries it whole inside its
// owner's lines, never opens a Part lite and never asks for a Part's pack (see Navigator.isViewable /
// toEntityPack) — and is authorized as part of it, so a standalone read would only bypass the owner. An entity
// that IS opened on its own but has an owner of sorts (a document shared by several, a workflow's main entity
// in a legacy application, where Signum labelled such documents Part) is a SharedPart.
// Not consulted by Database.retrieve itself: the module code that owns a part retrieves it freely.

export namespace StandaloneRetrieval {

    /** Throws (403, with a message saying what to retrieve instead) when `type` is a Part. */
    export function assertAllowed(type: Type<Entity>): void {
        if (isPartType(type))
            throw new UnauthorizedAccessException(
                `${type.name} is a part and cannot be retrieved on its own: retrieve the entity that holds it.`);
    }
}
