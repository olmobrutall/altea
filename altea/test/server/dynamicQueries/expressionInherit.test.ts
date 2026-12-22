import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { table } from "@altea/altea/server/table";
import { Entity } from "@altea/altea/data/entity";
import { RootToken } from "@altea/altea/data/dynamicQuery/tokens/rootToken";
import { ExtensionToken } from "@altea/altea/data/dynamicQuery/tokens/extensionToken";
import { serializeExtensionInfo } from "@altea/altea/data/dynamicQuery/tokenSerializer";
import { ExpressionContainer } from "@altea/altea/server/dynamicQuery/expressionContainer";
import "@altea/altea/server/dynamicQuery/queryLogic";
import "@altea/altea/server/dynamicQuery/tokenExpressions";
import { MusicLogic } from "../MusicLogic";
import { ArtistEntity } from "../../data/music";
import { NoteWithDateEntity } from "../../data/note";

// Signum's `ExtensionInfo.Inherit`: an expression registered with `inherit: false` is offered only on tokens of
// exactly the type it is registered on, not on its subclasses. On a LOCAL container, so no sibling suite sees it.

const sb = new SchemaBuilder();
sb.settings.isPostgres = false;
MusicLogic.start(sb);
sb.complete();

const container = new ExpressionContainer();
container.register(Entity, q((e: Entity) => table(NoteWithDateEntity).filter(q(n => n.target.is(e)))), { key: "BaseInherited", niceName: () => "Base inherited" });
container.register(Entity, q((e: Entity) => table(NoteWithDateEntity).filter(q(n => n.target.is(e)))), { key: "BaseOnly", niceName: () => "Base only", inherit: false });
container.register(ArtistEntity, q((a: ArtistEntity) => a.name), { key: "ArtistOnly", niceName: () => "Artist only", inherit: false });

const keysOf = (token: RootToken): string[] => container.getExtensionsTokens(token).map(t => t.key);

describe("an expression registered with inherit: false", () => {
    test("is offered on its own type", () => {
        assert.ok(keysOf(new RootToken(ArtistEntity)).includes("ArtistOnly"));
    });

    test("is not offered on a subclass, an inherited one is", () => {
        const keys = keysOf(new RootToken(ArtistEntity));
        assert.ok(keys.includes("BaseInherited"), keys.join(", "));
        assert.ok(!keys.includes("BaseOnly"), keys.join(", "));
    });

    test("the blob says when it does not inherit", () => {
        const tokens = container.getExtensionsTokens(new RootToken(ArtistEntity)) as ExtensionToken[];
        assert.equal(serializeExtensionInfo(tokens.single(t => t.key === "ArtistOnly").info).inherit, false);
        assert.ok(!("inherit" in serializeExtensionInfo(tokens.single(t => t.key === "BaseInherited").info)));
    });
});
