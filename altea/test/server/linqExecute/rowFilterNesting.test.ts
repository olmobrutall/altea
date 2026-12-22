import { test, describe, afterEach } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { table, bindAndOptimize } from "@altea/altea/server/table";
import { QueryFormatter, type FormattedQuery } from "@altea/altea/server/linq/queryFormatter";
import { Expression, type LambdaExpression } from "@altea/altea/server/linq/expressions";
import { replaceParameter } from "@altea/altea/server/linq/expressionReplacer";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { Connector } from "@altea/altea/server/connection/connector";
import { LiteralType, quotedFunction, type RuntimeType } from "@altea/altea/server/runtimeTypes";
import type { AdditionalBindingSpec, QueryFilterOptions } from "@altea/altea/server/schema/entityEvents";
// The handler type signumCompat no longer names (EntityEvents.queryFilter takes QueryFilterOptions).
type QueryFilterHandler = (options: QueryFilterOptions) => LambdaExpression | undefined;
import type { Entity, Type } from "@altea/altea/data/entity";
import type { Quoted } from "quote-transformer/quoted";
import { MusicLogic } from "../MusicLogic";
import { seedTypeCachesForTest } from "../seedTypeCaches";
import { AlbumEntity, LabelEntity } from "../../data/music";

// Row filters as Signum's QueryFilterer applies them: the raw filter is cleaned with `filter: false`, so
// it is simplified like a query (method expanders run) and a table read INSIDE it is not filtered again.
// Additional bindings get the same treatment, and their value lambda is built per query.
// Offline: binding reads the schema only.

class FakeConnector extends Connector {
    constructor(schema: any) { super(schema, false, 128); }
    override executeQuery(): Promise<unknown[]> { return Promise.resolve([]); }
    openConnection(): Promise<any> { throw new Error("not used"); }
    closeConnection(): Promise<void> { return Promise.resolve(); }
    cleanDatabase(): Promise<void> { return Promise.resolve(); }
}

const sb = new SchemaBuilder();
sb.settings.isPostgres = false;
MusicLogic.start(sb);
sb.complete();
seedTypeCachesForTest(sb.schema);
const fake = new FakeConnector(sb.schema);

function format(query: { expression: any }): FormattedQuery {
    const proj = Connector.withConnector(fake, () => bindAndOptimize(query.expression, sb.schema, false));
    return QueryFormatter.format(proj.select, false);
}

function asQuoted<T>(q: Quoted<(e: T) => boolean>): Quoted<(e: T) => boolean> { return q; }

function filterOf<T>(predicate: Quoted<(e: T) => boolean>): QueryFilterHandler {
    return ({ elementType }) => Expression.fromQuotedLambda(predicate as never, [elementType]);
}

const installed: { type: Type<Entity>; hook: QueryFilterHandler }[] = [];
function install<T extends Entity>(type: Type<T>, hook: QueryFilterHandler): void {
    sb.schema.entityEvents(type).queryFilter.push(hook);
    installed.push({ type, hook });
}

afterEach(() => {
    for (const { type, hook } of installed.splice(0)) {
        const hooks = sb.schema.entityEvents(type).queryFilter;
        hooks.splice(hooks.indexOf(hook), 1);
    }
});

const occurrences = (sql: string, re: RegExp) => sql.match(new RegExp(re.source, "gi"))?.length ?? 0;

// A query-only predicate whose meaning is supplied by a method expander, as `inCondition` is.
function recentAlbum(_a: AlbumEntity): boolean { throw new Error("query only"); }
const recentAlbumSf = quotedFunction(recentAlbum);
recentAlbumSf.__resultType = () => LiteralType.boolean;
recentAlbumSf.__methodExpander = (_instance, args) => {
    const lambda = Expression.fromQuotedLambda(asQuoted<AlbumEntity>(q(a => a.year > 1987)), [args[0].type as RuntimeType]);
    return replaceParameter(lambda.body, lambda.parameters[0], args[0]);
};

describe("row filters are not filtered again", () => {

    test("a filter reading its own type binds once, without recursing", () => {
        install(AlbumEntity, filterOf(asQuoted<AlbumEntity>(q(a => table(AlbumEntity).some(q(b => b.label.is(a.label) && b.year > 1990)).$v))));

        const { sql, parameters } = format(table(AlbumEntity));

        assert.equal(occurrences(sql, /\bFROM dbo\.Album\b/), 2, "the outer source and the one read inside its filter");
        assert.equal(parameters.filter(p => p === 1990).length, 1, "the inner read is not wrapped in the filter again");
    });

    test("a filter reading another filtered type sees it unfiltered", () => {
        install(LabelEntity, filterOf(asQuoted<LabelEntity>(q(l => l.name == "hidden-label"))));
        install(AlbumEntity, filterOf(asQuoted<AlbumEntity>(q(a => table(LabelEntity).some(q(l => l.is(a.label))).$v))));

        assert.ok(format(table(LabelEntity)).parameters.includes("hidden-label"), "a plain Label query is filtered");

        const albums = format(table(AlbumEntity));
        assert.match(albums.sql, /EXISTS/);
        assert.ok(!albums.parameters.includes("hidden-label"), "the Label read inside Album's filter is not filtered");
    });

    test("a query outside the filter is still filtered", () => {
        install(LabelEntity, filterOf(asQuoted<LabelEntity>(q(l => l.name == "hidden-label"))));

        const { parameters } = format(table(AlbumEntity).filter(q(a => table(LabelEntity).some(q(l => l.is(a.label))).$v)));

        assert.ok(parameters.includes("hidden-label"));
    });
});

describe("row filters are simplified like a query", () => {

    test("a method expander in a filter expands", () => {
        install(AlbumEntity, filterOf(asQuoted<AlbumEntity>(q(a => recentAlbum(a)))));

        assert.ok(format(table(AlbumEntity)).parameters.includes(1987));
    });

    test("an expander nested inside a read the filter makes expands too", () => {
        install(LabelEntity, filterOf(asQuoted<LabelEntity>(q(l => table(AlbumEntity).some(q(a => a.label.is(l) && recentAlbum(a))).$v))));

        assert.ok(format(table(LabelEntity)).parameters.includes(1987));
    });
});

describe("additional bindings are built per query", () => {

    function withSpec<R>(spec: AdditionalBindingSpec<AlbumEntity>, fn: () => R): R {
        const specs = sb.schema.entityEvents(AlbumEntity).additionalBindings;
        specs.push(spec);
        try { return fn(); }
        finally { specs.splice(specs.indexOf(spec), 1); }
    }

    test("the value lambda is asked once per query, with that query's state", () => {
        let current = "first";
        let calls = 0;
        const spec: AdditionalBindingSpec<AlbumEntity> = {
            valueLambda: (): LambdaExpression => {
                calls++;
                const name = current;
                return Expression.fromQuotedLambda(asQuoted<AlbumEntity>(q(a => a.name == name)), [table(AlbumEntity).elementType]);
            },
            set: () => { },
        };

        withSpec(spec, () => {
            assert.ok(format(table(AlbumEntity)).parameters.includes("first"));
            current = "second";
            const second = format(table(AlbumEntity).filter(q(a => table(AlbumEntity).some(q(b => b.label.is(a.label))).$v)));
            assert.ok(second.parameters.includes("second"));
            assert.ok(!second.parameters.includes("first"));
        });
        assert.equal(calls, 2);
    });

    test("undefined leaves the query without the binding", () => {
        const spec: AdditionalBindingSpec<AlbumEntity> = {
            valueLambda: () => undefined,
            set: () => assert.fail("not bound"),
        };

        const without = format(table(AlbumEntity)).sql;
        withSpec(spec, () => assert.equal(format(table(AlbumEntity)).sql, without));
    });

    test("a table read inside the value lambda is not row-filtered", () => {
        install(LabelEntity, filterOf(asQuoted<LabelEntity>(q(l => l.name == "hidden-label"))));
        const spec: AdditionalBindingSpec<AlbumEntity> = {
            valueLambda: () => Expression.fromQuotedLambda(asQuoted<AlbumEntity>(q(a => table(LabelEntity).some(q(l => l.is(a.label))).$v)), [table(AlbumEntity).elementType]),
            set: () => { },
        };

        withSpec(spec, () => assert.ok(!format(table(AlbumEntity)).parameters.includes("hidden-label")));
    });
});
