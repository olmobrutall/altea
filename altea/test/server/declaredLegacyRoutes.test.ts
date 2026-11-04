import { test, describe, afterEach } from "vitest";
import assert from "node:assert/strict";
import { reflect } from "@altea/altea/data/reflection";
import { EmbeddedEntity, Entity, MixinEntity } from "@altea/altea/data/entity";
import { entity, quoted, legacyPropertyRoute } from "@altea/altea/data/decorators";
import { MixinDeclarations } from "@altea/altea/data/mixinDeclarations";
import { setLegacyPropertyPaths } from "@altea/altea/data/propertyRoute";
import { declaredLegacyRoutes } from "@altea/altea/server/propertyRouteLogic";

// `@legacyPropertyRoute` marks a method ported from a C# PROPERTY, whose route a Signum database stores. A
// computed property on a MIXIN is a route of the owner, `[Mixin].Member` (BPMPortal's
// `[UserMixin].LastNameFirstName` on User). DB-free.

@entity("Main", "Master")
class LrPersonEntity extends Entity {
    firstName: string;

    @legacyPropertyRoute
    @quoted displayName(): string { return this.firstName; }

    @legacyPropertyRoute("Renamed")
    @quoted renamedHere(): string { return this.firstName; }
}

@reflect
class LrPersonMixin extends MixinEntity {
    lastName: string;

    @legacyPropertyRoute
    @quoted lastNameFirst(): string { return this.lastName; }
}

MixinDeclarations.register(LrPersonEntity, LrPersonMixin);

// Signum's FilePathEmbedded.FileLengthString in miniature: a computed property on an EMBEDDED.
@reflect
class LrFileEmbedded extends EmbeddedEntity {
    length: number;

    @legacyPropertyRoute
    @quoted lengthString(): string { return String(this.length); }
}

@entity("Main", "Master")
class LrDocumentEntity extends Entity {
    file: LrFileEmbedded | null;
}

describe("declaredLegacyRoutes", () => {
    afterEach(() => setLegacyPropertyPaths(false));

    test("the type's own members, derived or named", () => {
        setLegacyPropertyPaths(true);
        const routes = declaredLegacyRoutes(LrPersonEntity);
        assert.ok(routes.includes("DisplayName"));
        assert.ok(routes.includes("Renamed"));
    });

    test("a member of a mixin declared on the type is the owner's [Mixin].Member route", () => {
        setLegacyPropertyPaths(true);
        assert.ok(declaredLegacyRoutes(LrPersonEntity).includes("[LrPersonMixin].LastNameFirst"));
    });
    test("a member of an embedded the type reaches is dotted onto the embedded's route", () => {
        setLegacyPropertyPaths(true);
        assert.ok(declaredLegacyRoutes(LrDocumentEntity).includes("File.LengthString"), declaredLegacyRoutes(LrDocumentEntity).join(", "));
    });
});
