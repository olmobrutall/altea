import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { ModelEntity } from "@altea/altea/data/entity";
import "@altea/altea/data/globals";
import { Connector } from "@altea/altea/server/connection/connector";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { Column, QueryRequest, Pagination } from "@altea/altea/server/dynamicQuery/requests";
import { ResultTable } from "@altea/altea/server/dynamicQuery/resultTable";
import { SubTokensOptionsAll } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import "@altea/altea/server/dynamicQuery/fluentIncludeQuery"; // activates FluentInclude.withQuery
import "@altea/altea/server/dynamicQuery/tokenExpressions";
import { MusicLogic } from "../MusicLogic";
import { AlbumEntity, LabelEntity } from "../../data/music";
import { DynamicQueryContainer } from "@altea/altea/server/dynamicQuery/dynamicQueryContainer";
import { AutoDynamicQueryCore, ManualDynamicQueryCore } from "@altea/altea/server/dynamicQuery/dynamicQueryCore";
import { table } from "@altea/altea/server/table";

// DynamicQueryContainer: the registry backing QueryLogic.queries. withQuery() (parameterless)
// registers a lazy AutoDynamicQueryCore keyed by the entity type; the container exposes the query
// names, resolves the (lazily-built, cached) core, and executes a QueryRequest into a ResultTable.

const O = SubTokensOptionsAll;
const sb = new SchemaBuilder();
sb.settings.isPostgres = false;
MusicLogic.start(sb); // AlbumEntity is opted into a parameterless query
sb.complete();

class FakeConnector extends Connector {
    constructor() { super(sb.schema, false, 128); }
    override executeQuery(): Promise<unknown[]> { return Promise.resolve([]); }
    openConnection(): Promise<any> { throw new Error("not used"); }
    closeConnection(): Promise<void> { return Promise.resolve(); }
    cleanDatabase(): Promise<void> { return Promise.resolve(); }
}
const fake = new FakeConnector();

describe("DynamicQueryContainer", () => {
    const Queries = QueryLogic.queries;

    test("withQuery registers the query under the entity type", () => {
        assert.ok(Queries.getQueryNames().includes(AlbumEntity));
    });

    test("tryGetCore resolves and caches the core (built once)", () => {
        const first = Queries.tryGetCore(AlbumEntity);
        assert.ok(first != undefined);
        assert.equal(Queries.tryGetCore(AlbumEntity), first, "same instance on the second call (ResetLazy)");
    });

    test("tryGetCore of an unregistered query is undefined; getCore throws", () => {
        class Unregistered extends ModelEntity { }
        assert.equal(Queries.tryGetCore(Unregistered), undefined);
        assert.throws(() => Queries.getCore(Unregistered));
    });

    test("rootToken delegates to the core (the entity root, key \"\")", () => {
        const root = Queries.rootToken(AlbumEntity);
        assert.equal(root.fullKey(), "");
        assert.equal(root.isEntity(), true);
        assert.equal(root.fullKey(), QueryLogic.getRootToken(AlbumEntity).fullKey(), "same root QueryLogic exposes");
    });

    test("executeQueryAsync runs the request through the pipeline into a ResultTable", async () => {
        // Navigate value tokens rootlessly off the entity-root token (key "").
        const root = Queries.rootToken(AlbumEntity);
        const tok = (name: string) => root.subToken(name, O)!;
        const request = new QueryRequest(
            AlbumEntity,
            [],
            [],
            [new Column(tok("name")), new Column(tok("year"))],
            new Pagination.Firsts(10),
        );
        // The fake connector returns no rows; we assert the pipeline runs and the ResultTable is
        // shaped by the request (the entity is the row identity, not a value column).
        const rt = await Connector.withConnector(fake, () => Queries.executeQueryAsync(request));
        assert.ok(rt instanceof ResultTable);
        assert.deepEqual(rt.columns.map(c => c.token.fullKey()), ["Name", "Year"]);
        assert.equal(rt.rows.length, 0);
    });
});

// A query is registered under the type it RETURNS, so the name is the row type: an auto core takes it from
// the registration and is DESCRIBED without being built — building folds the query's parameter-free calls,
// and a filter reading the current user (the Inbox's IsForMe) would need a signed-in user just to be
// described. The promise is asserted where it can be: a core declaring another type, and a query whose
// built element type is not its name.
describe("a query's name is its row type", () => {

    test("an auto query is described without building it", () => {
        const container = new DynamicQueryContainer();
        container.register(AlbumEntity, () => new AutoDynamicQueryCore(() => { throw new Error("the query was built"); }));
        assert.equal(container.getCore(AlbumEntity).getRootType(), AlbumEntity);
        assert.equal(container.rootToken(AlbumEntity).subToken("name", O)!.fullKey(), "Name");
    });

    test("a core declaring another row type is refused", () => {
        const container = new DynamicQueryContainer();
        container.register(AlbumEntity, () => AutoDynamicQueryCore.fromEntity(LabelEntity));
        assert.throws(() => container.getCore(AlbumEntity), /declares the row type 'LabelEntity'/);
        container.register(LabelEntity, () => new ManualDynamicQueryCore(AlbumEntity, () => Promise.reject(new Error("unused"))));
        assert.throws(() => container.getCore(LabelEntity), /declares the row type 'AlbumEntity'/);
    });

    test("a query returning another type than its name is refused when it runs", async () => {
        const container = new DynamicQueryContainer();
        container.register(AlbumEntity, () => new AutoDynamicQueryCore(() => table(LabelEntity)));
        const request = new QueryRequest(AlbumEntity, [], [], [], new Pagination.Firsts(10));
        await assert.rejects(Connector.withConnector(fake, () => container.executeQueryAsync(request)),
            /The query 'AlbumEntity' returns 'LabelEntity'/);
    });
});
