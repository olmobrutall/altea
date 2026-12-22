import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { table, bindAndOptimize } from "@altea/altea/server/table";
import { Connector } from "@altea/altea/server/connection/connector";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { QueryFormatter } from "@altea/altea/server/linq/queryFormatter";
import { ProjectionExpression } from "@altea/altea/server/linq/expressions.sql";
import { ParameterExpression, CallExpression, PropertyExpression, LambdaExpression } from "@altea/altea/server/linq/expressions";
import { ClassType, ArrayType, LiteralType } from "@altea/altea/server/runtimeTypes";
import { Implementations } from "@altea/altea/data/implementations";
import { SubTokensOptionsAll } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import { BuildExpressionContext, ExpressionBox } from "@altea/altea/server/dynamicQuery/tokenExpressions";
import { RootToken } from "@altea/altea/data/dynamicQuery/tokens/rootToken";
import { ExtensionToken } from "@altea/altea/data/dynamicQuery/tokens/extensionToken";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { ExpressionContainer } from "@altea/altea/server/dynamicQuery/expressionContainer";
import { PropertyRoute } from "@altea/altea/data/propertyRoute";
import "@altea/altea/server/dynamicQuery/fluentIncludeQuery"; // withExpressionTo / withExpressionFrom
import "@altea/altea/server/dynamicQuery/tokenExpressions";
import { MusicLogic } from "../MusicLogic";
import { ArtistEntity, BandEntity, AlbumEntity, SongEmbedded } from "../../data/music";
import { Entity } from "@altea/altea/data/entity";
import { NoteWithDateEntity } from "../../data/note";

// Phase-4: ExpressionContainer / withExpressionTo / withExpressionFrom. A registered cross-entity
// expression shows up as a sub-token whose BuildExpression inlines the registered lambda against the
// parent.

const O = SubTokensOptionsAll;
const sb = new SchemaBuilder();
sb.settings.isPostgres = false;
// MusicLogic.start registers the ENTITY-valued expression `Album.withExpressionFrom(ArtistEntity,
// a => a.albums())` → an `albums` extension token on Artist (auto niceName = AlbumEntity plural).
MusicLogic.start(sb);
// A SCALAR expression is not an entity navigation, so withExpressionTo/From (which auto-derive the
// niceName from a target entity) don't apply — register it directly with an explicit niceName thunk.
QueryLogic.expressions.register(ArtistEntity, q((a: ArtistEntity) => a.albumCount()), { niceName: () => "Album Count" });
// A clean single-route expression (a plain navigation) — its token should expose the route + inherit
// the route's IsAllowed via the MetadataVisitor.
QueryLogic.expressions.register(ArtistEntity, q((a: ArtistEntity) => a.name), { key: "artistName", niceName: () => "Artist Name" });
// Registered on the abstract ROOT — Signum's `Register((Entity o) => o.OperationLogs(), …)` shape, for an
// expression EVERY entity offers, plus the SAME body on a concrete type so the two can be compared.
//
// On a LOCAL container, not `QueryLogic.expressions`: a registration on the root really does add a
// sub-token to every entity in the process, which is the point — and the suites share one process, so a
// sibling asserting the exact sub-token set of an @implementedByAll reference would see it. Module level
// all the same, because the transformer stamps a `Quoted<…>` argument where it is WRITTEN and one nested
// inside a `test(() => …)` callback is left unstamped.
const rootContainer = new ExpressionContainer();
rootContainer.register(Entity, q((e: Entity) => table(NoteWithDateEntity).filter(q(n => n.target.is(e)))),
    { key: "rootNotes", niceName: () => "Root Notes" });
rootContainer.register(ArtistEntity, q((a: ArtistEntity) => table(NoteWithDateEntity).filter(q(n => n.target.is(a)))),
    { key: "perTypeNotes", niceName: () => "Per Type Notes" });
// Signum's ForceIsAllowed: the answer replaces the one derived from the columns the body reads.
let forcedReason: string | null = "Forced";
rootContainer.register(ArtistEntity, q((a: ArtistEntity) => a.name),
    { key: "forcedName", niceName: () => "Forced Name", forceIsAllowed: () => forcedReason });
// withExpressionFrom keys on the lambda's PARAMETER type: configured off the BandEntity include but
// with an ArtistEntity-param lambda, so `friendsCovariant` (an entity collection) registers on ARTIST.
sb.include(BandEntity)
    .withExpressionFrom(ArtistEntity, q(a => a.friendsCovariant()));
sb.complete();

class FakeConnector extends Connector {
    constructor() { super(sb.schema, false, 128); }
    override executeQuery(): Promise<unknown[]> { return Promise.resolve([]); }
    openConnection(): Promise<any> { throw new Error("not used"); }
    closeConnection(): Promise<void> { return Promise.resolve(); }
    cleanDatabase(): Promise<void> { return Promise.resolve(); }
}
const fake = new FakeConnector();

function entityToken(): RootToken {
    return new RootToken(ArtistEntity);
}

function bandEntityToken(): RootToken {
    return new RootToken(BandEntity);
}

describe("registered expressions appear as sub-tokens", () => {
    test("Artist's Entity column exposes the registered albums + albumCount + friendsCovariant", () => {
        const keys = entityToken().subTokens(O).map(t => t.key);
        assert.ok(keys.includes("Albums"));
        assert.ok(keys.includes("AlbumCount"));
        assert.ok(keys.includes("FriendsCovariant"));
    });

    test("an entity projection carries element implementations, collection sub-tokens + auto plural niceName", () => {
        const al = entityToken().subToken("albums", O)!;
        assert.ok(al instanceof ExtensionToken);
        assert.equal(al.getElementImplementations()!.only(), AlbumEntity);
        const subKeys = al.subTokens(O).map(t => t.key);
        assert.ok(subKeys.includes("Element"));
        assert.ok(subKeys.includes("Count"));
        // withExpressionFrom auto-derived the niceName from the target entity's NicePluralName.
        assert.equal(al.niceName(), "Albums");
    });

    test("an expression registered on the abstract ROOT is inherited by every concrete type", () => {
        // Signum registers `OperationLogs` once for `Entity` and its extension-token lookup walks the base
        // chain. altea's lookup already did; what refused was the REGISTRATION, because the source meta was
        // seeded with `Implementations.by(Entity)` — "Entity is not an Entity". The root now means byAll.
        for (const type of [ArtistEntity, BandEntity, AlbumEntity]) {
            const keys = rootContainer.getExtensionsTokens(new RootToken(type)).map(t => t.key);
            assert.ok(keys.includes("rootNotes"), `${type.name} should inherit the root registration, got ${keys}`);
        }
    });

    test("a root-sourced token is indistinguishable from the same expression registered per type", () => {
        const toks = rootContainer.getExtensionsTokens(new RootToken(ArtistEntity));
        const fromRoot = toks.single(t => t.key === "rootNotes");
        const perType = toks.single(t => t.key === "perTypeNotes");
        // every FACET of the type, not the object: `type` is a resolver CLOSURE, so two structurally
        // identical TypeReferences are never reference-equal.
        const facets = (t: any) => ({ array: t.type.array, typeName: t.type.typeName, lite: t.type.lite, subTypeName: t.type.subTypeName });
        assert.deepEqual(facets(fromRoot), facets(perType));
        assert.equal(fromRoot.subTokens(O).length, perType.subTokens(O).length);
    });

    test("withExpressionFrom keys on the lambda's parameter type, not the include's type", () => {
        // Registered off Include(BandEntity) but with an ArtistEntity-param lambda → shows on Artist…
        assert.ok(entityToken().subTokens(O).map(t => t.key).includes("FriendsCovariant"));
        // …and NOT on Band (the source is the param type Artist, not the FluentInclude's Band).
        assert.ok(!bandEntityToken().subTokens(O).map(t => t.key).includes("FriendsCovariant"));
    });
});

describe("extension token inherits metadata from its expression (MetadataVisitor)", () => {
    test("a clean single-route expression exposes its PropertyRoute", () => {
        const t = entityToken().subToken("artistName", O)!;
        assert.match(t.getPropertyRoute()!.toString(), /\(Artist\)\.name/);
    });

    test("a computed/void expression (albumCount) has no single route", () => {
        assert.equal(entityToken().subToken("albumCount", O)!.getPropertyRoute(), undefined);
    });

    test("isAllowed is inherited from the expression's source route", () => {
        const name = entityToken().subToken("artistName", O)!;
        assert.equal(name.isAllowed(), null); // allowed by default
        try {
            PropertyRoute.isAllowedCallback = r => /\(Artist\)\.name/.test(r.toString()) ? "Denied" : null;
            assert.equal(name.isAllowed(), "Denied");
            // albumCount is a void aggregate → no provenance → stays allowed.
            assert.equal(entityToken().subToken("albumCount", O)!.isAllowed(), null);
        } finally {
            PropertyRoute.isAllowedCallback = undefined;
        }
    });

    test("forceIsAllowed replaces the source route's answer, read each time", () => {
        const forced = rootContainer.getExtensionsTokens(new RootToken(ArtistEntity)).single(t => t.key === "forcedName");
        try {
            assert.equal(forced.isAllowed(), "Forced");
            forcedReason = null;
            PropertyRoute.isAllowedCallback = r => /\(Artist\)\.name/.test(r.toString()) ? "Denied" : null;
            assert.equal(forced.isAllowed(), null, "the route is denied, but the forced answer wins");
        } finally {
            PropertyRoute.isAllowedCallback = undefined;
            forcedReason = "Forced";
        }
    });
});

describe("extension token inlines the registered expression", () => {
    test("Entity.albumCount → e.albumCount() (explicit niceName thunk), binds to a count subquery over albums", () => {
        const ac = entityToken().subToken("albumCount", O)!;
        assert.equal(ac.niceName(), "Album Count"); // the () => string thunk supplied at registration

        const param = new ParameterExpression("e", new ClassType(ArtistEntity));
        const ctx = new BuildExpressionContext(param.type, param, new Map([["Entity", new ExpressionBox(param)]]));
        const body = ac.buildExpression(ctx);
        // buildExtension inlines the (already-expanded) albumCount body, correlating `this` → the
        // parent artist `e`: count albums whose author is `e`.
        assert.match(body.toString(), /\.count\(\)/);
        assert.match(body.toString(), /author/);

        const q = table(ArtistEntity);
        const mapCall = new CallExpression(new PropertyExpression(q.expression, "map"), [new LambdaExpression([param], body)], new ArrayType(LiteralType.number));
        const sql = Connector.withConnector(fake, () => {
            const proj = bindAndOptimize(mapCall, sb.schema, false, true) as ProjectionExpression;
            assert.ok(proj instanceof ProjectionExpression);
            return QueryFormatter.format(proj.select, false).sql.toLowerCase();
        });
        assert.match(sql, /count/);
        assert.match(sql, /album/);
    });
});

// An expression's source is any BaseEntity, not just an Entity: registering on an EMBEDDED puts the token
// on the embedded's own tokens, reached through whatever owns it. `register` used to be typed to Entity
// and `getExtensionsTokens` resolved the source with `entityCtorOf` (an `is(Entity)` test), so an embedded
// source was rejected by the compiler and invisible at runtime — the restriction was incidental, not a
// rule about what an expression can be registered on.
describe("an expression registered on an EMBEDDED", () => {
    test("shows up as a sub-token of the embedded, reached through its owner", () => {
        const container = new ExpressionContainer();
        container.register(SongEmbedded, q((s: SongEmbedded) => s.name), { key: "songTitle", niceName: () => "Song Title" });

        const bonusTrack = new RootToken(AlbumEntity).subToken("bonusTrack", O)!;
        assert.ok(bonusTrack, "the embedded is reachable from its owner");

        const tokens = container.getExtensionsTokens(bonusTrack);
        assert.deepEqual(tokens.map(t => t.key), ["songTitle"]);
        assert.ok(tokens[0] instanceof ExtensionToken);
        assert.equal(tokens[0]!.niceName(), "Song Title");
        assert.equal(tokens[0]!.fullKey(), "BonusTrack.songTitle");
    });

    test("an entity's own registrations are not offered on an unrelated embedded", () => {
        const container = new ExpressionContainer();
        container.register(ArtistEntity, q((a: ArtistEntity) => a.name), { key: "artistName", niceName: () => "Artist Name" });

        const bonusTrack = new RootToken(AlbumEntity).subToken("bonusTrack", O)!;
        assert.deepEqual(container.getExtensionsTokens(bonusTrack).map(t => t.key), []);
    });
});
