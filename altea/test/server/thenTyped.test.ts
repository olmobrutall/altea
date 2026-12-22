import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { reflect } from "@altea/altea/data/reflection"; // anchor for the transformer's @field injection
import { Entity, EmbeddedEntity } from "@altea/altea/data/entity";
import { entity } from "@altea/altea/data/decorators";
import { ClassType, LiteralType, RuntimeType } from "@altea/altea/server/runtimeTypes";
import {
    markStable, isQueryReadablePromise, stableRuntimeType, stableValue, type StablePromise,
} from "@altea/altea/server/stablePromise";
import { ResetLazy } from "@altea/altea/server/resetLazy";
import { withPromisesLoaded } from "@altea/altea/server/promiseResolution";
import "@altea/altea/server/table"; // installs `.$v` and `.thenTyped`

// `thenTyped` projects a stable promise onto one of its members and keeps it usable by `.$v`. The two
// properties that matter are the ones `.$v` checks, and neither fails loudly if it regresses — an unstable
// derivation is refused at fold time with a confusing message, and a mistyped one silently changes what a
// query token IS. So both are pinned here.

@reflect
class ThenMailConfig extends EmbeddedEntity {
    urlLeft: string;
    sendEmails: boolean;
}

@entity("Main", "Master")
class ThenConfig extends Entity {
    environment: string;
    email: ThenMailConfig;
}

/** A cache's promise: memoised by its producer, typed, and stamped with its value. */
function cached<T>(value: T, runtimeType: () => RuntimeType): StablePromise<T> {
    return markStable(Promise.resolve(value), runtimeType, { value });
}

function config(): ThenConfig {
    return ThenConfig.create({
        environment: "Test",
        email: ThenMailConfig.create({ urlLeft: "http://localhost:5173", sendEmails: false }),
    });
}

describe("thenTyped", () => {

    test("the derived promise is QUERY-READABLE, which a plain .then never is", async () => {
        const source = cached(config(), () => new ClassType(ThenConfig));

        assert.ok(!isQueryReadablePromise(source.then(c => c.email)), "a plain .then must not qualify");
        assert.ok(isQueryReadablePromise(source.thenTyped(q(c => c.email))));
    });

    test("the same member off the same source is the SAME promise — the stability .$v demands", () => {
        const source = cached(config(), () => new ClassType(ThenConfig));

        assert.equal(source.thenTyped(q(c => c.email)), source.thenTyped(q(c => c.email)));
        // …and a DIFFERENT member is a different promise, as it should be.
        assert.notEqual(source.thenTyped(q(c => c.email)), source.thenTyped(q(c => c.environment)));
    });

    test("the type is derived from the source's, without awaiting anything", () => {
        const source = cached(config(), () => new ClassType(ThenConfig));

        const email = source.thenTyped(q(c => c.email));
        const type = stableRuntimeType(email as never);
        assert.ok(type instanceof ClassType, String(type));
        assert.equal((type as ClassType).constructorFunction, ThenMailConfig);

        // A nested path walks every step.
        const urlLeft = source.thenTyped(q(c => c.email.urlLeft));
        assert.equal(stableRuntimeType(urlLeft as never), LiteralType.string);
    });

    test("an already-loaded source projects its value immediately, not a microtask later", () => {
        const source = cached(config(), () => new ClassType(ThenConfig));

        const email = source.thenTyped(q(c => c.email)) as { resolvedValue?: { value: ThenMailConfig } };
        assert.equal(email.resolvedValue?.value.urlLeft, "http://localhost:5173");
    });

    test("it still behaves as a promise", async () => {
        const source = cached(config(), () => new ClassType(ThenConfig));
        assert.equal((await source.thenTyped(q(c => c.email))).urlLeft, "http://localhost:5173");
    });

    test("a ONE-OFF promise does not OFFER it — deriving from one could never converge", () => {
        // The member is installed per instance by `markStable`, not on Promise.prototype, so this is not a
        // refusal at all: an ordinary promise simply has nothing to call.
        const oneOff = Promise.resolve(config()) as Partial<StablePromise<ThenConfig>>;
        assert.equal(oneOff.thenTyped, undefined);
    });

    test("an UNTYPED cache still derives a stable promise — most settings are never read in a query", () => {
        // `markStable` with no runtimeType: an ordinary globalLazy, which is what an app's configuration row
        // is. Demanding a type here would fail every module's settings thunk at runtime.
        const value = config();
        const source = markStable(Promise.resolve(value), undefined, { value });

        const email = source.thenTyped(q(c => c.email));
        assert.equal(source.thenTyped(q(c => c.email)), email, "still memoised per member path");
        assert.ok(!isQueryReadablePromise(email), "…and honestly still not readable inside a query");
        assert.equal((email as { resolvedValue?: { value: ThenMailConfig } }).resolvedValue?.value.urlLeft,
            "http://localhost:5173");
    });

    test("a selector that is not a plain member read is refused", () => {
        const source = cached(config(), () => new ClassType(ThenConfig));
        assert.throws(() => source.thenTyped(q(c => c.email.urlLeft + c.environment)), /ONE member path/);
    });

    // The reason the memoisation matters. A query that reads a COLD cache through `.$v` throws
    // PromiseNotLoaded naming the promise; `withPromisesLoaded` awaits exactly that one and runs the
    // region again. A derivation minted fresh on each attempt would name a different promise every time —
    // the region would await one object and then read another, and converge only by running out of
    // attempts. So the loop is driven here for real, against a genuinely cold ResetLazy.
    test("a COLD cache read through a derivation converges in one retry", async () => {
        const lazy = new ResetLazy(async () => config(), () => new ClassType(ThenConfig));

        let attempts = 0;
        const urlLeft = await withPromisesLoaded(() => {
            attempts++;
            return stableValue(lazy.value().thenTyped(q(c => c.email.urlLeft))) as string;
        });

        assert.equal(urlLeft, "http://localhost:5173");
        // One attempt that found it cold, one that succeeded. More would mean the region awaited a
        // promise other than the one the next attempt went on to read.
        assert.equal(attempts, 2);
    });

    test("the derivation of an in-flight source is the SAME promise the region awaits", () => {
        const lazy = new ResetLazy(async () => config(), () => new ClassType(ThenConfig));

        // Both reads happen while the load is still in flight, which is exactly the window a retry sits in.
        const first = lazy.value().thenTyped(q(c => c.email));
        const second = lazy.value().thenTyped(q(c => c.email));

        assert.equal(first, second);
    });

    // Memoised, but NOT past an invalidation — which is what makes it safe to read a derivation through a
    // thunk and unsafe to capture one. A caller that holds the promise holds the value it was stamped with,
    // for good; a caller that re-reads `lazy.value().thenTyped(...)` follows the reset.
    test("a reset produces a FRESH derivation carrying the new value", async () => {
        let urlLeft = "http://first";
        const lazy = new ResetLazy(
            async () => ThenConfig.create({
                environment: "Test",
                email: ThenMailConfig.create({ urlLeft, sendEmails: false }),
            }),
            () => new ClassType(ThenConfig));

        const before = lazy.value().thenTyped(q(c => c.email.urlLeft));
        assert.equal(await before, "http://first");

        urlLeft = "http://second";
        lazy.reset();

        const after = lazy.value().thenTyped(q(c => c.email.urlLeft));
        assert.notEqual(after, before, "a reset must not hand back the derivation of the old value");
        assert.equal(await after, "http://second");
        // …and the captured one is exactly as stale as it looks.
        assert.equal(await before, "http://first");
    });
});
