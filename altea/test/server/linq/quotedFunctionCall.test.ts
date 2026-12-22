import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import type { Quoted } from "quote-transformer/quoted";
import { withQuoted } from "@altea/altea/data/decorators";
import { Expression } from "@altea/altea/server/linq/expressions";
import { ClassType } from "@altea/altea/server/runtimeTypes";
import { ArtistEntity, BandEntity, type IAuthorEntity } from "../../data/music";

// A `withQuoted` FREE function is expanded the same whether it is called by its own name — `fn(x)` — or as
// a member of a namespace or class — `Ns.fn(x)`. The second used to bind the namespace as the body's first
// parameter (as if it were a method's `this`) and shift the arguments, so `x instanceof …` folded against
// the namespace and the whole expression silently became NULL (`WHERE NULL`). DB-free: the expansion
// happens when the lambda is converted.

const authorName = withQuoted((a: IAuthorEntity): string | null =>
    a instanceof ArtistEntity ? (a as ArtistEntity).name : a instanceof BandEntity ? (a as BandEntity).name : null);

namespace AuthorQueries {
    export const name: (a: IAuthorEntity) => string | null = authorName;

    export const nameOrDefault = withQuoted((a: IAuthorEntity, def: string): string =>
        (a instanceof ArtistEntity ? (a as ArtistEntity).name : null) ?? def);

    export const nameTwoArgs = authorName as unknown as (a: unknown, b: unknown) => string | null;
}

const isDead = withQuoted(function (this: ArtistEntity): boolean {
    return this.dead;
}) as unknown as (a: ArtistEntity) => boolean;

class AuthorStatics {
    static readonly name2 = authorName;
}

function asQuoted<T extends Function>(q: Quoted<T>): Quoted<T> { return q; }

const expand = (lambda: Quoted<(a: ArtistEntity) => unknown>): string =>
    Expression.fromQuotedLambda(lambda, [new ClassType(ArtistEntity)]).body.toString();

describe("a quoted free function", () => {
    const direct = asQuoted(q((a: ArtistEntity) => authorName(a)));
    const viaNamespace = asQuoted(q((a: ArtistEntity) => AuthorQueries.name(a)));
    const viaClass = asQuoted(q((a: ArtistEntity) => AuthorStatics.name2(a)));

    test("expands to its body called by its own name", () => {
        const body = expand(direct);
        assert.match(body, /instanceof/);
        assert.match(body, /\.name/);
    });

    test("expands to the same body called as a namespace member", () => {
        assert.equal(expand(viaNamespace), expand(direct));
    });

    test("expands to the same body called as a static member of a class", () => {
        assert.equal(expand(viaClass), expand(direct));
    });

    test("takes every argument, in order", () => {
        const body = expand(asQuoted(q((a: ArtistEntity) => AuthorQueries.nameOrDefault(a, "none"))));
        assert.match(body, /\.name/);
        assert.match(body, /none/);
    });
});

describe("a quoted call that cannot be expanded fails instead of folding to NULL", () => {
    const tooManyArgs = asQuoted(q((a: ArtistEntity) => AuthorQueries.nameTwoArgs(a, a)));
    const methodWithoutReceiver = asQuoted(q((a: ArtistEntity) => isDead(a)));

    test("more arguments than the expression takes", () => {
        assert.throws(() => expand(tooManyArgs), /takes 1 argument\(s\), the call passes 2/);
    });

    test("a method's expression (it takes `this`) called with no receiver", () => {
        assert.throws(() => expand(methodWithoutReceiver), /takes a receiver/);
    });
});
