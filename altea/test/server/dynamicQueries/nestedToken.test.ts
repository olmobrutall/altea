import { test, describe, beforeAll } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { SubTokensOptionsAll } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import { CollectionNestedToken } from "@altea/altea/data/dynamicQuery/tokens/collectionNestedToken";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { Column, FilterCondition, FilterOperationKeys, Order, OrderTypeKeys, Pagination, QueryRequest } from "@altea/altea/server/dynamicQuery/requests";
import { ResultTable } from "@altea/altea/server/dynamicQuery/resultTable";
import "@altea/altea/server/dynamicQuery/tokenExpressions";
import { hasDb, start } from "../setup";
import { table } from "@altea/altea/server/table";
import { AlbumEntity } from "../../data/music";

const O = SubTokensOptionsAll;
const token = (key: string) => QueryLogic.getToken(AlbumEntity, key, O);

describe.skipIf(!hasDb)("CollectionNestedToken", () => {
    beforeAll(async () => { await start(); });

    test("a Nested token is a sub-token of a collection", () => {
        const nested = token("Songs.Nested");
        assert.ok(nested instanceof CollectionNestedToken);
        assert.equal(token("Songs.Nested.Name").hasNested()?.fullKey(), "Songs.Nested");
        assert.equal(token("Name").hasNested(), undefined);
    });

    test("the columns under it come back as one nested table per row", async () => {
        const request = new QueryRequest(AlbumEntity, [], [new Order(token("Name"))],
            [new Column(token("Name")), new Column(token("Songs.Nested.Name")), new Column(token("Songs.Nested.Seconds"))]);

        const result = await QueryLogic.queries.executeQueryAsync(request);
        const albums = await table(AlbumEntity).orderBy(q(a => a.name)).toArray();

        assert.equal(result.rows.length, albums.length);
        assert.deepEqual(result.columns.map(c => c.token.fullKey()), ["Name", "Songs.Nested"]);

        result.rows.forEach((row, i) => {
            const songs = row.getValue(token("Songs.Nested")) as ResultTable;
            assert.ok(songs instanceof ResultTable);
            assert.deepEqual(songs.columns.map(c => c.token.fullKey()), ["Songs.Nested.Name", "Songs.Nested.Seconds"]);
            assert.deepEqual(
                songs.rows.map(r => r.getValue(token("Songs.Nested.Name"))).sort(),
                albums[i].songs.map(s => s.name).sort());
        });
    });

    test("a filter and an order over it apply to the nested table, not to the rows", async () => {
        const name = token("Songs.Nested.Name");
        const request = new QueryRequest(AlbumEntity,
            [new FilterCondition(name, FilterOperationKeys.StartsWith, "S")],
            [new Order(name, OrderTypeKeys.Descending)],
            [new Column(token("Name")), new Column(name)],
            new Pagination.Firsts(1000));

        const result = await QueryLogic.queries.executeQueryAsync(request);
        const albums = await table(AlbumEntity).toArray();

        assert.equal(result.rows.length, albums.length);

        const total = result.rows.flatMap(row => {
            const names = (row.getValue(token("Songs.Nested")) as ResultTable).rows.map(r => r.getValue(name) as string);
            assert.ok(names.every(n => n.toLowerCase().startsWith("s")));
            assert.deepEqual(names, [...names].sort().reverse());
            return names;
        });

        assert.equal(total.length, albums.flatMap(a => a.songs).filter(s => s.name.toLowerCase().startsWith("s")).length);
    });
});
