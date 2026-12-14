import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { Entity, EmbeddedEntity, type BaseEntity, type Type } from "@altea/altea/data/entity";
import { entity, translatable } from "@altea/altea/data/decorators";
import { reflect } from "@altea/altea/data/reflection";
import { PropertyRouteMessage } from "@altea/altea/data/propertyRouteEntity";
import { table } from "@altea/altea/server/table";
import { Connector } from "@altea/altea/server/connection/connector";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { QueryFormatter } from "@altea/altea/server/linq/queryFormatter";
import { DQueryable } from "@altea/altea/server/dynamicQuery/dQueryable";
import { SubTokensOptionsAll, type QueryToken } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import { TranslatedToken } from "@altea/altea/data/dynamicQuery/tokens/translatedToken";
import { RootToken } from "@altea/altea/data/dynamicQuery/tokens/rootToken";
import "@altea/altea/server/dynamicQuery/tokenExpressions";

// Signum's TranslatedToken: offered under a @translatable string. Without @altea/altea-translations no
// provider is installed, so the column is the stored value.

const O = SubTokensOptionsAll;

@reflect
class TrProbeLabelEmbedded extends EmbeddedEntity {
    @translatable
    caption: string;
}

@reflect
class TrProbeOffEmbedded extends EmbeddedEntity {
    @translatable
    caption: string;
}

@entity("Main", "Master")
class TrProbeEntity extends Entity {
    @translatable
    title: string;

    code: string;

    label: TrProbeLabelEmbedded;

    @translatable(false)
    off: TrProbeOffEmbedded;
}

function tok(ctor: Type<BaseEntity>, path: string): QueryToken {
    let t: QueryToken = new RootToken(ctor);
    for (const step of path.split("."))
        t = t.subToken(step, O)!;
    return t;
}
const keysOf = (path: string): string[] => tok(TrProbeEntity, path).subTokens(O).map(t => t.key);

describe("Translated sub-token", () => {
    test("offered under a @translatable string, also inside an embedded", () => {
        assert.ok(keysOf("title").includes("Translated"));
        assert.ok(keysOf("label.caption").includes("Translated"));
    });

    test("not offered under a plain string, a disabled sub-tree, or a route-less token", () => {
        assert.ok(!keysOf("code").includes("Translated"));
        assert.ok(!keysOf("off.caption").includes("Translated"));
        assert.ok(!keysOf("ToString").includes("Translated"));
    });

    test("is a string with the parent's route, and does not nest", () => {
        const t = tok(TrProbeEntity, "title.Translated");
        assert.ok(t instanceof TranslatedToken);
        assert.equal(t.fullKey(), "Title.Translated");
        assert.equal(t.type.typeName, "String");
        assert.ok(t.getPropertyRoute()!.equals(tok(TrProbeEntity, "title").getPropertyRoute()!));
        const subKeys = t.subTokens(O).map(s => s.key);
        assert.ok(!subKeys.includes("Translated"));
        assert.ok(subKeys.includes("Length"));
    });

    test("captions", () => {
        const t = tok(TrProbeEntity, "title.Translated");
        assert.equal(t.toString(), PropertyRouteMessage.Translated.niceToString());
        assert.equal(t.niceName(), `${tok(TrProbeEntity, "title").niceName()} (${PropertyRouteMessage.Translated.niceToString()})`);
    });

    test("with no translations module the column is the stored value", () => {
        for (const isPostgres of [true, false]) {
            const sb = new SchemaBuilder();
            sb.settings.isPostgres = isPostgres;
            sb.include(TrProbeEntity);
            sb.complete();
            class FakeConnector extends Connector {
                constructor() { super(sb.schema, isPostgres, 128); }
                override executeQuery(): Promise<unknown[]> { return Promise.resolve([]); }
                openConnection(): Promise<any> { throw new Error("not used"); }
                closeConnection(): Promise<void> { return Promise.resolve(); }
                cleanDatabase(): Promise<void> { return Promise.resolve(); }
            }
            const connector = new FakeConnector();
            const sql = Connector.withConnector(connector, () => {
                const dq = (table(TrProbeEntity).toDQueryable() as DQueryable).select([tok(TrProbeEntity, "title.Translated")]);
                return QueryFormatter.format(dq.bindProjection().select, isPostgres).sql.toLowerCase();
            });
            assert.match(sql, /title/);
            assert.doesNotMatch(sql, /coalesce|isnull/);
        }
    });
});
