import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/server/context.node";
import { init } from "@altea/altea/data/reflection";
import { Temporal, Decimal } from "@altea/altea/data/basics";
import { Lite } from "@altea/altea/data/lite";
import type { ExecuteSymbol } from "@altea/altea/data/operations";
import { SchemaBuilder } from "@altea/altea/server/schema";
import "@altea/altea/server/fluentOperations";
import { OperationArgs } from "@altea/altea/server/operationArgs";
import { EnumOf, LiteOf, Primitive, TemporalOf, CustomType } from "@altea/altea/server/typeRefs";
import { ReflectionServer } from "@altea/altea/server/reflectionServer";
import { buildTypeInfos } from "@altea/altea/server/typeInfos";
import { AlbumEntity, AlbumState, ArtistEntity } from "../../data/music";

// An operation's extra arguments, found BY TYPE (Signum's GetArg), converting the plain-JSON strings a
// generic client sends: ISO dates, enum member names, Type;id lites.

describe("OperationArgs", () => {
    test("a value already of the type is found as is", () => {
        const date = Temporal.PlainDate.from("2026-12-20");
        const args = OperationArgs.wrap([3, date]);
        assert.equal(args.getArg(TemporalOf("PlainDate")), date);
        assert.equal(args.getArg(Primitive("number")), 3);
        assert.equal(args[0], 3, "still an array");
    });

    test("strings convert by the requested type, and replace the string in the array", () => {
        const args = OperationArgs.wrap(["2026-12-20T09:30", "Saved", "Album;3"]);
        const when = args.getArg(Temporal.PlainDateTime);
        assert.ok(when instanceof Temporal.PlainDateTime);
        assert.equal(when.hour, 9);
        assert.ok(args[0] instanceof Temporal.PlainDateTime);
        assert.equal(args.getArg(EnumOf(AlbumState)), AlbumState.Saved);
        const lite = args.getLiteArg(AlbumEntity);
        assert.ok(lite instanceof Lite);
        assert.equal(lite.id, 3);
        assert.equal(args.tryGetLiteArg(ArtistEntity), undefined, "an Album lite is not an Artist lite");
    });

    test("a JSON number becomes a Decimal when a decimal is asked for", () => {
        const d = OperationArgs.wrap([12.5]).getArg(Primitive("decimal"));
        assert.ok(d instanceof Decimal);
        assert.equal(d.toString(), "12.5");
    });

    test("two of one type is an error; none is an error only for getArg", () => {
        assert.throws(() => OperationArgs.wrap([1, 2]).getArg(Primitive("number")), /2 arguments of type number/);
        assert.throws(() => OperationArgs.wrap(["x"]).getArg(TemporalOf("PlainDate")), /needs an argument of type PlainDate; none of 'x' is one/);
        assert.equal(OperationArgs.wrap([]).tryGetArg(TemporalOf("PlainDate")), undefined);
    });

    test("wrap keeps an OperationArgs, and array methods return plain arrays", () => {
        const a = OperationArgs.wrap([1]);
        assert.equal(OperationArgs.wrap(a), a);
        assert.ok(!(a.map(x => x) instanceof OperationArgs));
    });
});

namespace ArgOp {
    export const Rate: ExecuteSymbol<AlbumEntity> = init();
    export const Twice: ExecuteSymbol<AlbumEntity> = init();
    export const Custom: ExecuteSymbol<AlbumEntity> = init();
}

describe("declared args", () => {
    new SchemaBuilder().include(AlbumEntity).withExecute(ArgOp.Rate, {
        args: [TemporalOf("PlainDate"), EnumOf(AlbumState), LiteOf(ArtistEntity)],
        execute: () => { },
    });

    test("reach /typeInfos on the operation, with the type's operations", () => {
        const ti = buildTypeInfos(ReflectionServer.toWire(ReflectionServer.buildMetadata("en")));
        const op = ti.types["Album"]?.operations?.["ArgOp.Rate"];
        assert.ok(op != null);
        assert.equal(op.operationType, "Execute");
        assert.deepEqual(op.args, [{ name: "PlainDate" }, { name: "AlbumState", isEnum: true }, { name: "Artist", isLite: true }]);
    });

    test("the same type twice, or a CustomType, is refused at registration", () => {
        assert.throws(() => new SchemaBuilder().include(AlbumEntity).withExecute(ArgOp.Twice, {
            args: [TemporalOf("PlainDate"), TemporalOf("PlainDate")], execute: () => { },
        }), /declares the argument type .* twice/);
        assert.throws(() => new SchemaBuilder().include(AlbumEntity).withExecute(ArgOp.Custom, {
            args: [CustomType<unknown>()], execute: () => { },
        }), /CustomType has no RuntimeType/);
    });
});
