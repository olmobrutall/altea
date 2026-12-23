import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import "@altea/altea/server/fluentOperations";
import { table } from "@altea/altea/server/table";
import { Connector } from "@altea/altea/server/connection/connector";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { QueryFormatter } from "@altea/altea/server/linq/queryFormatter";
import { DQueryable } from "@altea/altea/server/dynamicQuery/dQueryable";
import { FilterCondition, FilterOperationKeys } from "@altea/altea/server/dynamicQuery/requests";
import { SubTokensOptionsAll, type QueryToken } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import { RootToken } from "@altea/altea/data/dynamicQuery/tokens/rootToken";
import { setTranslatedFieldExpressionProvider } from "@altea/altea/server/dynamicQuery/tokenExpressions";
import { TranslatedInstanceLogic } from "../../server/TranslatedInstanceLogic";
import { ColorEntity } from "../data/catalog";
import { TypeCaches } from "@altea/altea/server/typeLogic";
import { TypeEntity } from "@altea/altea/data/typeEntity";
import type { Entity, PrimaryKey, Type } from "@altea/altea/data/entity";
import { cleanTypeName } from "@altea/altea/data/registration";

// The SQL a `Translated` column lowers to, on both dialects, with no database. The route row's id is
// what the provider reads from the routes table, so here the expression is installed with a fixed one.

const O = SubTokensOptionsAll;

function sqlFor(isPostgres: boolean, path: string, filterValue?: string): { sql: string, parameters: unknown[] } {
    const sb = new SchemaBuilder();
    sb.settings.isPostgres = isPostgres;
    TranslatedInstanceLogic.start(sb, () => "en");
    sb.include(ColorEntity).withQuery();
    sb.complete();
    seedTypeIds(sb.schema);
    setTranslatedFieldExpressionProvider(() => TranslatedInstanceLogic.translatedTextExpression(42, "es-AR"));

    class FakeConnector extends Connector {
        constructor() { super(sb.schema, isPostgres, 128); }
        override executeQuery(): Promise<unknown[]> { return Promise.resolve([]); }
        openConnection(): Promise<any> { throw new Error("not used"); }
        closeConnection(): Promise<void> { return Promise.resolve(); }
        cleanDatabase(): Promise<void> { return Promise.resolve(); }
    }
    return Connector.withConnector(new FakeConnector(), () => {
        let token: QueryToken = new RootToken(ColorEntity);
        for (const step of path.split("."))
            token = token.subToken(step, O)!;
        let dq = table(ColorEntity).toDQueryable() as DQueryable;
        if (filterValue != undefined)
            dq = dq.where([new FilterCondition(token, FilterOperationKeys.EqualTo, filterValue)]);
        dq = dq.select([token]);
        return QueryFormatter.format(dq.bindProjection().select, isPostgres);
    });
}

describe("Translated column SQL", () => {
    for (const isPostgres of [true, false]) {
        test(isPostgres ? "PostgreSQL: a LATERAL subquery, exact culture before neutral" : "SQL Server: an OUTER APPLY subquery, exact culture before neutral", () => {
            const { sql, parameters } = sqlFor(isPostgres, "Name.Translated");
            const lower = sql.toLowerCase().replace(/\s+/g, " ").replace(/_/g, "");
            assert.match(lower, isPostgres ? /left join lateral \(/ : /outer apply \(/);
            assert.match(lower, isPostgres ? /limit 1/ : /select top 1/);
            assert.match(lower, /from translation\.translatedinstance/);
            // `rowId` is a column in legacy mode only, and only there does the subquery test it.
            assert.doesNotMatch(lower, /rowid/);
            assert.match(lower, isPostgres ? /order by length\(\w+\.name\) desc/ : /order by len\(\w+\.name\) desc/);
            // the fallback, the stored value, is selected beside the translation
            assert.match(lower, /\w+\.translatedtext, \w+\.name/);
            assert.ok(parameters.includes(42), "the route row id");
            assert.ok(parameters.includes("es-AR"));
            assert.ok(parameters.includes("es"));
        });
    }

    for (const isPostgres of [true, false]) {
        test((isPostgres ? "PostgreSQL" : "SQL Server") + ": filtering on it coalesces to the stored value in SQL", () => {
            const { sql } = sqlFor(isPostgres, "Name.Translated", "Rojo");
            assert.match(sql.toLowerCase(), /where[\s\S]*(coalesce|isnull)\(/);
        });
    }

    test("the plain column is untouched", () => {
        const { sql } = sqlFor(true, "Code");
        assert.doesNotMatch(sql.toLowerCase(), /translated/);
    });
});

// Offline there is no `basics.type` to read the @implementedByAll discriminators from, so the ids are invented.
function seedTypeIds(schema: SchemaBuilder["schema"]): void {
    const typeToId = new Map<Type<Entity>, PrimaryKey>();
    const idToType = new Map<PrimaryKey, Type<Entity>>();
    const idToEntity = new Map<PrimaryKey, TypeEntity>();
    for (const [type] of schema.tables) {
        if (typeof type !== "function")
            continue;
        const id = typeToId.size + 1;
        const te = TypeEntity.create({ className: type.name, cleanName: cleanTypeName(type), tableName: schema.table(type).name.name, package: "" });
        te.id = id;
        te.isNew = false;
        typeToId.set(type, id);
        idToType.set(id, type);
        idToEntity.set(id, te);
    }
    schema.typeCaches.preset(new TypeCaches(typeToId, idToType, idToEntity));
}
