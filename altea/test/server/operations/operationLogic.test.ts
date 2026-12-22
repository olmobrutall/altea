import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { Connector } from "@altea/altea/server/connection/connector";
import { SchemaBuilder } from "@altea/altea/server/schema";
import "@altea/altea/server/fluentOperations"; // FluentInclude.withStateMachine / withExecute / …
import { Graph } from "@altea/altea/server/graph";
import { Operations, OperationLogic } from "@altea/altea/server/operationLogic";
import { inState } from "@altea/altea/server/operation";
import { CollectionMessage } from "@altea/altea/data/dynamicQueries";
import { toInt } from "@altea/altea/data/basics";
import "@altea/altea/data/globals"; // Array.prototype.joinComma
import { AlbumEntity, AlbumState, ArtistEntity } from "../../data/music";
import { AlbumOperation } from "../../data/music";

// Phase 3 — OperationLogic + the fluent operations. Runs OFFLINE: construct and avoidImplicitSave
// execute do no DB work, and RealTransaction.start is lazy, so Transaction.create never
// opens the fake connection. canExecute needs no transaction at all. (The implicit
// save()/delete() paths are one line onto already-tested code and are exercised in the
// DB-gated suites.)
class FakeConnector extends Connector {
    constructor() { super({} as any, false, 128); }
    override executeQuery(): Promise<unknown[]> { return Promise.resolve([]); }
    openConnection(): Promise<any> { throw new Error("no DB in this offline test"); }
    closeConnection(): Promise<void> { return Promise.resolve(); }
    cleanDatabase(): Promise<void> { return Promise.resolve(); }
}
const fake = new FakeConnector();
const offline = <T>(fn: () => Promise<T>): Promise<T> => Connector.withConnector(fake, fn);

// …and no OperationLogEntity row either, which has to be said out loud: writing one is a real INSERT, and
// a log that cannot be written now FAILS the operation (it used to be swallowed into console.error, which
// is how every operation log in eastwind went missing unnoticed). `OperationLogic.logOperation` is
// Signum's own opt-out — the predicate its `SaveLog` consults — so this suite is the offline half of the
// operation layer and the DB-gated suites cover the row.
OperationLogic.logOperation = () => false;

// The album state machine. Operations are declared on the include, so this suite opens a bare
// SchemaBuilder for one — it builds the table from reflection and touches no database.
// `withStateMachine(a => a.state, …)` is Signum's `Graph<AlbumEntity, AlbumState>.GetState`, stamped
// onto every operation the block declares.
new SchemaBuilder().include(AlbumEntity).withStateMachine(q(a => a.state), sm => {
    sm.withConstruct(AlbumOperation.Create, {
        toStates: [AlbumState.New],
        construct: () => AlbumEntity.create({ state: AlbumState.New }),
    })
        .withConstruct(AlbumOperation.CreateInvalid, {
            toStates: [AlbumState.New],
            construct: () => AlbumEntity.create({ state: AlbumState.Saved }), // violates toStates
        })
        .withConstructFrom(AlbumEntity, AlbumOperation.Clone, {
            toStates: [AlbumState.New],
            construct: from => AlbumEntity.create({ state: AlbumState.New, name: from.name }),
        })
        .withConstructFromMany(ArtistEntity, AlbumOperation.CreateFromArtists, {
            toStates: [AlbumState.New],
            construct: lites => AlbumEntity.create({ state: AlbumState.New, name: `Compilation of ${lites.length}` }),
        })
        .withExecute(AlbumOperation.Save, {
            fromStates: [AlbumState.New, AlbumState.Saved],
            toStates: [AlbumState.Saved],
            canBeNew: true,
            avoidImplicitSave: true, // keep the transition offline; persistence proven elsewhere
            execute: a => { a.state = AlbumState.Saved; },
        })
        .withExecute(AlbumOperation.OnlyWhenSaved, {
            // A state-guarded no-op: it may only run from Saved, and it leaves the album there. `toStates`
            // used to be omitted here — Signum's GraphState.AssertIsValid rejects that at registration, and
            // ExecuteOptionsWithState now rejects it at compile time.
            fromStates: [AlbumState.Saved],
            toStates: [AlbumState.Saved],
            avoidImplicitSave: true,
            execute: () => { /* no-op */ },
        })
        .withDelete(AlbumOperation.Delete, {
            fromStates: [AlbumState.Saved],
        });
});

// Compile-time discrimination checks — never executed, only type-checked. If the
// From/FromMany/Simple markers ever stopped keeping the constructor kinds distinct, the
// unused `@ts-expect-error` directives would fail the build. This is the safety half of
// the ConstructSymbol<T, From<F>> design.
async function _kindDiscrimination(): Promise<void> {
    // @ts-expect-error — Clone is From<…>; construct() only accepts a Simple ConstructSymbol
    await Operations.construct(AlbumOperation.Clone);
    // @ts-expect-error — Create is Simple; constructFrom() needs a From<…> ConstructSymbol
    await Operations.constructFrom(AlbumEntity.create({}), AlbumOperation.Create);
    // @ts-expect-error — CreateFromArtists is FromMany<…>; constructFrom() needs From<…>
    await Operations.constructFrom(AlbumEntity.create({}), AlbumOperation.CreateFromArtists);
}
void _kindDiscrimination;

describe("OperationLogic / fluent operations", () => {
    test("register wires every operation into OperationLogic", () => {
        const keys = OperationLogic.registeredOperations().map(s => s.key);
        for (const k of ["AlbumOperation.Create", "AlbumOperation.Save", "AlbumOperation.Delete"])
            assert.ok(keys.includes(k), `expected ${k} registered`);
    });

    test("construct runs in a transaction and returns a new entity in the target state", async () => {
        const album = await offline(() => Operations.construct(AlbumOperation.Create));
        assert.ok(album instanceof AlbumEntity);
        assert.equal(album.state, AlbumState.New);
        assert.equal(album.isNew, true);
    });

    test("construct enforces toStates", async () => {
        await assert.rejects(
            () => offline(() => Operations.construct(AlbumOperation.CreateInvalid)),
            /State should be New instead of Saved/); // the NICE names, never the ordinals
    });

    // Signum's `OperationLogic.InState` — the state guard a hand-written `canExecute` / `canConstruct`
    // writes when the graph cannot (a ConstructFrom has no `fromStates`). It is the SAME sentence the
    // graph's own transition check produces, which is why `stateError` now delegates to it.
    test("inState answers null in an allowed state and the graph's own message otherwise", () => {
        assert.equal(inState(AlbumState.Saved, AlbumState, AlbumState.Saved), null);
        assert.equal(inState(AlbumState.Saved, AlbumState, AlbumState.New, AlbumState.Saved), null);

        assert.equal(inState(AlbumState.New, AlbumState, AlbumState.Saved),
            "State should be Saved instead of New"); // the NICE names, never the ordinals
    });

    test("inState lists several allowed states the way the graph does", () => {
        const message = inState(AlbumState.New, AlbumState, AlbumState.Saved, AlbumState.Saved);
        assert.match(String(message), new RegExp(CollectionMessage.Or.niceToString()));
    });

    test("execute applies the state transition and returns the same instance", async () => {
        const album = AlbumEntity.create({ state: AlbumState.New });
        const result = await offline(() => Operations.execute(album, AlbumOperation.Save));
        assert.equal(result, album);
        assert.equal(result.state, AlbumState.Saved);
    });

    test("constructFrom builds a new entity from a source", async () => {
        // `author` is not padding: the log's `toLite()` renders `toString()`, which reads it.
        const source = AlbumEntity.create({
            state: AlbumState.Saved, name: "Original", author: ArtistEntity.create({ name: "A1" }),
        });
        // Saved means saved: constructFrom rejects a new source unless canBeNew, and the operation LOG it
        // writes takes the origin's `toLite()`, which refuses an entity with no id. Clearing `isNew`
        // without giving one leaves a state no retrieved entity is ever in.
        source.id = toInt(1); source.isNew = false;
        const clone = await offline(() => Operations.constructFrom(source, AlbumOperation.Clone));
        assert.ok(clone instanceof AlbumEntity);
        assert.notEqual(clone, source);
        assert.equal(clone.state, AlbumState.New);
        assert.equal(clone.name, "Original");
    });

    test("constructFrom rejects a new source entity", async () => {
        const source = AlbumEntity.create({ state: AlbumState.Saved }); // isNew
        await assert.rejects(
            () => offline(() => Operations.constructFrom(source, AlbumOperation.Clone)),
            /is new/);
    });

    test("constructFromMany builds a new entity from many lites", async () => {
        const a1 = ArtistEntity.create({ name: "A1" });
        const a2 = ArtistEntity.create({ name: "A2" });
        const lites = [a1.toLite(true), a2.toLite(true)]; // fat lites (sources are new)
        const album = await offline(() => Operations.constructFromMany(lites, AlbumOperation.CreateFromArtists));
        assert.ok(album instanceof AlbumEntity);
        assert.equal(album.state, AlbumState.New);
        assert.equal(album.name, "Compilation of 2");
    });

    test("execute rejects when the from-state is wrong", async () => {
        const album = AlbumEntity.create({ state: AlbumState.New });
        album.isNew = false; // not new, but in New state — OnlyWhenSaved requires Saved
        await assert.rejects(
            () => offline(() => Operations.execute(album, AlbumOperation.OnlyWhenSaved)),
            /State should be Saved instead of New/); // the NICE names, never the ordinals
    });

    test("canExecute gates on isNew, fromStates and returns null when allowed", async () => {
        const brandNew = AlbumEntity.create({ state: AlbumState.New });
        assert.equal(await Operations.canExecute(brandNew, AlbumOperation.Save), null); // canBeNew + New in from
        assert.match((await Operations.canExecute(brandNew, AlbumOperation.Delete))!, /is new/);

        const savedButNewState = AlbumEntity.create({ state: AlbumState.New });
        savedButNewState.isNew = false;
        assert.match((await Operations.canExecute(savedButNewState, AlbumOperation.Delete))!, /State should be/);

        const proper = AlbumEntity.create({ state: AlbumState.Saved });
        proper.isNew = false;
        assert.equal(await Operations.canExecute(proper, AlbumOperation.Delete), null);
    });

    test("delete rejects a new entity before touching the DB", async () => {
        const album = AlbumEntity.create({ state: AlbumState.Saved }); // isNew
        await assert.rejects(
            () => offline(() => Operations.delete(album, AlbumOperation.Delete)),
            /is new/);
    });

    // Operations are real classes — createable/replaceable/removable from outside the state machine.
    test("operations can be replaced and removed from outside the state machine", async () => {
        const original = OperationLogic.findOperation(AlbumOperation.Save);
        assert.ok(original instanceof Graph.Execute);

        // A fresh standalone Graph.Execute with stricter fromStates, swapped in via replace.
        const replacement = new Graph.Execute<AlbumEntity, AlbumState>(AlbumEntity, AlbumOperation.Save, {
            getState: q(a => a.state),
            fromStates: [AlbumState.Saved],
            toStates: [AlbumState.Saved],
            avoidImplicitSave: true,
            execute: () => { /* no-op */ },
        });
        OperationLogic.register(replacement, /* replace */ true);
        assert.equal(OperationLogic.findOperation(AlbumOperation.Save), replacement);

        // The replacement's behaviour is live: a New album is now rejected by canExecute.
        const album = AlbumEntity.create({ state: AlbumState.New });
        album.isNew = false;
        // Nice-named through the LAZY `stateEnumOf`: a hand-built operation carries no stamped enum,
        // so the property route behind its selector is walked here — once — and memoised on it.
        assert.match((await Operations.canExecute(album, AlbumOperation.Save))!, /State should be Saved instead of New/);
        assert.equal((replacement as { stateEnum?: object | null }).stateEnum, AlbumState);

        // And it can be removed entirely.
        assert.equal(OperationLogic.unregister(AlbumOperation.Save), true);
        assert.equal(OperationLogic.tryFindOperation(AlbumOperation.Save), undefined);

        OperationLogic.register(original, /* replace */ true); // restore for any later runs
    });

    // Signum's CanExecute may query the database, so a guard may be async: the button state and the
    // operation itself both wait for it.
    test("an async canExecute disables the operation and stops it running", async () => {
        const original = OperationLogic.findOperation(AlbumOperation.OnlyWhenSaved);
        let ran = false;
        OperationLogic.register(new Graph.Execute<AlbumEntity, AlbumState>(AlbumEntity, AlbumOperation.OnlyWhenSaved, {
            getState: q(a => a.state),
            fromStates: [AlbumState.Saved],
            toStates: [AlbumState.Saved],
            avoidImplicitSave: true,
            canExecute: async a => { await Promise.resolve(); return a.name === "locked" ? "It is locked" : null; },
            execute: () => { ran = true; },
        }), /* replace */ true);
        try {
            const locked = AlbumEntity.create({ state: AlbumState.Saved, name: "locked", author: ArtistEntity.create({ name: "A1" }) });
            locked.id = toInt(1); locked.isNew = false;
            assert.equal(await Operations.canExecute(locked, AlbumOperation.OnlyWhenSaved), "It is locked");
            await assert.rejects(() => offline(() => Operations.execute(locked, AlbumOperation.OnlyWhenSaved)), /It is locked/);
            assert.equal(ran, false);

            const open = AlbumEntity.create({ state: AlbumState.Saved, name: "open", author: ArtistEntity.create({ name: "A1" }) });
            open.id = toInt(2); open.isNew = false;
            assert.equal(await Operations.canExecute(open, AlbumOperation.OnlyWhenSaved), null);
            await offline(() => Operations.execute(open, AlbumOperation.OnlyWhenSaved));
            assert.equal(ran, true);
        } finally {
            OperationLogic.register(original, /* replace */ true);
        }
    });

    test("overrideCanExecute wraps the registered guard, and the state check still runs first", async () => {
        const op = OperationLogic.findOperation(AlbumOperation.OnlyWhenSaved) as Graph.Execute<AlbumEntity, AlbumState>;
        const original = op.canExecute;
        try {
            op.overrideCanExecute(base => async a => a.name === "locked" ? "It is locked" : await base(a));

            const locked = AlbumEntity.create({ state: AlbumState.Saved, name: "locked" });
            locked.isNew = false;
            assert.equal(await Operations.canExecute(locked, AlbumOperation.OnlyWhenSaved), "It is locked");

            const open = AlbumEntity.create({ state: AlbumState.Saved, name: "open" });
            open.isNew = false;
            assert.equal(await Operations.canExecute(open, AlbumOperation.OnlyWhenSaved), null);

            const wrongState = AlbumEntity.create({ state: AlbumState.New, name: "locked" });
            wrongState.isNew = false;
            assert.match((await Operations.canExecute(wrongState, AlbumOperation.OnlyWhenSaved))!, /State should be/);
        } finally {
            op.canExecute = original;
        }
    });

    test("overrideCanDelete replaces the guard and drops a quoted one", async () => {
        const op = OperationLogic.findOperation(AlbumOperation.Delete) as Graph.Delete<AlbumEntity, AlbumState>;
        const original = op.canDelete;
        try {
            op.overrideCanDelete(() => () => "Never");
            assert.equal(op.canExecuteExpression, undefined);

            const album = AlbumEntity.create({ state: AlbumState.Saved });
            album.isNew = false;
            assert.equal(await Operations.canExecute(album, AlbumOperation.Delete), "Never");
        } finally {
            op.canDelete = original;
        }
    });

    test("the allowed states read as a comma-OR list", () => {
        // Signum's `FromStates.CommaOr(…)`. The separator carries its own spaces, as Signum's
        // `[Description(" or ")]` does — joinComma appends it with none of its own.
        assert.equal(CollectionMessage.Or.niceToString(), " or ");
        assert.equal(["New"].joinComma(CollectionMessage.Or.niceToString()), "New");
        assert.equal(["New", "Ordered"].joinComma(CollectionMessage.Or.niceToString()), "New or Ordered");
        assert.equal(["New", "Ordered", "Shipped"].joinComma(CollectionMessage.Or.niceToString()), "New, Ordered or Shipped");
    });

    test("withStateMachine stamps ONE selector and ONE resolved enum on every operation it declares", () => {
        // Signum reads a state-carrying operation's `StateType` straight off S; S is erased here, so the
        // block resolves the enum once from the selector's property route and stamps it. That stamp is
        // what a state error nice-names with, and what `getContextualCanExecute` GROUPS by to read the
        // machine's states in one query — so a second `withStateMachine` block over the same states joins
        // the same group. The shared selector instance is the other half of what the block stamps.
        const ops = [
            AlbumOperation.Create, AlbumOperation.CreateInvalid, AlbumOperation.Clone,
            AlbumOperation.CreateFromArtists, AlbumOperation.Save, AlbumOperation.OnlyWhenSaved,
            AlbumOperation.Delete,
        ].map(sym => OperationLogic.findOperation(sym) as { getState?: Function, stateEnum?: object | null });

        for (const op of ops) {
            assert.equal(op.stateEnum, AlbumState);
            assert.equal(op.getState, ops[0].getState); // the same function instance, not just an equal one
        }
    });
});
