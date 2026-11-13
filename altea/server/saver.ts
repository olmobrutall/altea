import { Entity, EmbeddedEntity } from '../data/entity';
import { bindParentsOwn } from '../data/parentEntity';
import type { Type, PrimaryKey } from '../data/entity';
import { cleanModified, forEachField } from '../data/changes';
import { getTypeInfo } from '../data/reflection';
import { IntegrityCheckException, checkFieldsAsync } from '../data/validation';
import { Corruption } from '../data/corruptMixin';
import {
    exploreModifiables,
    propagateModifications,
    saveDependencyGraph,
    fullIntegrityCheckAsync,
} from './graphExplorer';
import { insertEntityRows, updateEntityRow } from './save';
import { deleteRowsByIds } from './Database';
import { FieldEntityArray, FieldEmbedded, type EntityField } from './schema/field';
import { Connector } from './connection/connector';
import { Transaction } from './connection/transaction';
import { HeavyProfiler } from './profiler/heavyProfiler';

// Port of Signum's Saver (Engine/Saver.cs), adapted to altea's snapshot model.
//
// `entity.save()` saves the whole object graph reachable from the entity, in one
// transaction:
//   1. Integrity-check every reachable modifiable (entities and embeddeds); throw
//      on any error.
//   2. Compute the save set: every reachable *graph-modified* entity — those that
//      are self-modified (a new entity has no snapshot, so it always qualifies) plus
//      the owners/referrers a change propagates up to (so a parent's `ticks` bumps
//      when an owned child changed). Entities reachable only as unchanged references
//      stay untouched — their FK id is already known.
//   3. Wire owned child rows: for each collection (`T[]`) field, point each
//      element's back-reference FK at its owner and number it by @rowOrder. This
//      is what turns the loader's `members: [...]` into rows that carry the band's
//      id — the cascade Signum gets from MList.
//   4. Save in dependency order: an entity is written only once everything it
//      references (within the save set) has an id. INSERT (new) or UPDATE (existing).
//   5. Re-baseline every saved entity (clean snapshot) once the transaction commits.
//
// vs Signum: same SelfModified→propagate→Modified→save-only-modified shape, but
// self-modified is computed from the snapshot rather than tracked by setters. New rows
// of one table at one dependency level are INSERTed together in multi-row statements
// (save.ts insertEntityRows — Signum's InsertMany); UPDATEs are still one per row.

// `entity.save()` is declared and installed in ./logic (with the other entity/lite
// extension methods); it delegates to `Saver.save` below.

// Pre-write authorization seam (Signum's `EntityEventsGlobal.Saving` write gate). Each gate gets the full
// save set AFTER validation and BEFORE any row is written, and may `throw` (e.g. UnauthorizedAccessException)
// to abort the save. The authorization module pushes one that, as Signum's does, only COLLECTS the rows
// whose Write depends on a type condition and checks them at `Transaction.preRealCommit`, after every write.
// Async (like `entityEvents.saving`) so it can consult the role/rule cache. Empty by default.
export const preSaveGates: ((entities: Entity[]) => Promise<void>)[] = [];

export namespace Saver {
    export async function save(roots: Entity[]): Promise<void> {
        // Profiler: "DBSave" (Signum's Database.cs SaveList span) wraps the whole save; inside it a
        // "PreSaving" span is switched through the phases (Signum's Saver.cs
        // LogNoStackTrace("PreSaving").Switch("Integrity"/"Graph"/"SaveGroups")). No-op when disabled.
        using _dbSave = HeavyProfiler.log("DBSave", () => "SaveList<" + [...new Set(roots.map(r => r.constructor.name))].join(",") + ">");
        using log = HeavyProfiler.logNoStackTrace("PreSaving");
        // ONE transaction around the WHOLE save — PreSaving included — which is Signum's
        // `Database.Save` (`using (var tr = new Transaction()) { Saver.Save(...); tr.Commit(); }`, whose
        // Saver.Save runs PreSaving inside it). altea used to open it only around the write phase, and a
        // PreSaving handler that needs the ambient transaction then threw "No Transaction created yet":
        // @altea/altea-files' BigStringLogic registers the file write as a `Transaction.preRealCommit`
        // there, so every save of an entity with a File-mode BigString failed unless the CALLER happened
        // to be inside a transaction already. That is what silently swallowed every OperationLogEntity
        // (its DiffLog dumps are File-mode BigStrings, and `persistLog` logs and drops the failure).
        //
        // It costs nothing when nothing writes: `Transaction.create` is lazy — no connection is opened
        // until the first statement — and it NESTS, so a caller's ambient transaction is reused as before.
        return await Transaction.create(async () => {
            const all = exploreModifiables(roots);
            const schema = Connector.current().schema;

            // Parent back-pointers before anything reads the graph: a graph assembled in server code never
            // went through the codec or the Retriever, and both a PreSaving handler and the validation pass
            // below may carry a rule that reads the owner. `all` is every reachable modifiable, so one level
            // each is the whole graph.
            for (const m of all)
                bindParentsOwn(m);

            // Signum's EntityEvents<T>.PreSaving: fire on every reachable entity before validation, so
            // a module can normalise/populate the graph right before it is checked and written.
            for (const m of all)
                if (m instanceof Entity)
                    await schema.entityEvents(m.getType()).onPreSaving(m);

            // Signum's CorruptMixin.PreSaving: a corrupt entity is re-checked STRICTLY, and stops being
            // corrupt once it passes; the tolerant check below then lets the rest through.
            for (const m of all)
                if (m instanceof Entity)
                    await Corruption.preSaving(m, async () => (await checkFieldsAsync(m, "Saving"))?.errors);

            // Phase 3: the last-word validation, right before writing rows. Server-only validators that
            // were skipped earlier (disabled on "Client" / "ServerDeserialization") are enforced here.
            log?.switch("Integrity");
            const errors = await fullIntegrityCheckAsync(all, "Saving");
            if (errors.length > 0)
                throw new IntegrityCheckException(errors);

            // Save set = every graph-modified entity: self-modified ones plus the
            // owners/referrers a change rolls up to (so a parent's ticks bumps when an
            // owned child changed).
            log?.switch("Graph");
            const saveSet = propagateModifications(all);
            if (saveSet.size === 0)
                return;

            // Cascade wiring must happen before ordering so each child's back-reference
            // counts as a dependency on its (possibly new) owner.
            for (const owner of saveSet)
                wireOwnedChildren(owner);

            // Signum's EntityEvents<T>.Saving: after validation, before the DB write. Also snapshot
            // each entity's new-ness now (the INSERT clears isNew) so the Saved event can report it.
            const wasNew = new Map<Entity, boolean>();
            for (const e of saveSet) {
                wasNew.set(e, e.isNew);
                await schema.entityEvents(e.getType()).onSaving(e);
            }

            // Pre-write authorization seam: the full save set through each registered gate, after
            // validation and before a single row is written — a throw here rolls the transaction back
            // with nothing in it. (The type-condition Write check defers itself to pre-commit.)
            for (const gate of preSaveGates)
                await gate([...saveSet]);

            log?.switch("SaveGroups");
            // Orphan removal: a child dropped from an existing owner's collection is no longer
            // reachable, so it never enters the save set. Detect it by diffing the owner's
            // snapshot id-list against the current collection and delete the missing rows (with
            // owned-child cascade). Signum gets this from MList's tracked old rows.
            for (const owner of saveSet)
                await deleteCollectionOrphans(owner);

            // Dependency graph over the save set: edge A → B means "A references the new
            // entity B", so B must be inserted before A. Sinks (no out-edges) reference no
            // unsaved entity and can be written now.
            const graph = saveDependencyGraph(saveSet);

            // Break reference cycles (e.g. two new entities that own each other): the
            // feedback edges are inserted with their FK left NULL (Forbidden) and filled by
            // a deferred UPDATE once both ends have an id. Requires the cyclic FK to be a
            // nullable column — as in Signum, at least one edge of every cycle must be.
            const backEdges = graph.feedbackEdgeSet();
            const hasBackEdges = !backEdges.isEmpty;
            if (hasBackEdges)
                graph.removeEdges(backEdges.edges);

            // Topological save, level by level. Each pass takes every current sink (no
            // out-edge → every new entity it references is already written) and processes
            // the whole level, then removes it so its referrers become the next level's
            // sinks. `inv` (fixed) tells removeFullNode which in-edges to drop. New rows are
            // INSERTed grouped by table into multi-row statements, chunked under the dialect's
            // limits (the batching win for collections); existing rows UPDATE one at a time (updates don't batch cleanly
            // on node-pg — bulk stays bulkInsert/unsafeUpdate).
            const inv = graph.inverse();
            // Entity's cycle-deferral set (empty when there are no back edges → harmless).
            const forbiddenOf = (e: Entity): ReadonlySet<Entity> => backEdges.tryRelatedTo(e);
            while (graph.count > 0) {
                const sinks = [...graph.sinks()];
                if (sinks.length === 0)
                    throw new Error(
                        'Save-time reference cycle survived feedback-edge removal among: ' +
                        [...graph.nodes].map(e => e.constructor.name).join(', '));

                // INSERT new entities grouped by table, one multi-row statement per group.
                // `isNew` (Signum's discriminator) — not `id == null` — so a new entity that
                // already carries a client-assigned key still inserts (insertEntityRows writes
                // its explicit PK); an existing row (isNew == false) updates.
                const insertGroups = new Map<Type<Entity>, Entity[]>();
                for (const e of sinks)
                    if (e.isNew) {
                        let group = insertGroups.get(e.getType());
                        if (group == null) { group = []; insertGroups.set(e.getType(), group); }
                        group.push(e);
                    }
                for (const group of insertGroups.values())
                    await insertEntityRows(group, group.map(forbiddenOf));

                // UPDATE existing entities individually.
                for (const e of sinks)
                    if (!e.isNew)
                        await updateEntityRow(e, forbiddenOf(e));

                for (const e of sinks)
                    graph.removeFullNode(e, inv.relatedTo(e));
            }

            // Deferred-FK pass: each back-edge source was written with a NULL cyclic FK;
            // now that its targets have ids, re-UPDATE it to fill the real foreign key.
            if (hasBackEdges) {
                const deferredSources = new Set(backEdges.edges.map(x => x.from));
                for (const e of deferredSources)
                    await updateEntityRow(e);
            }

            // Signum's EntityEvents<T>.Saved: after the DB write, still inside the transaction
            // (so a handler's own writes are part of the same atomic save), and AWAITED. `wasNew` reflects
            // the state before the INSERT cleared isNew.
            for (const e of saveSet)
                await schema.entityEvents(e.getType()).onSaved(e, { wasNew: wasNew.get(e) ?? false, wasModified: true });

            // The back references were the owner ENTITY while it was written (its id is read at INSERT time); now it
            // has one, a `Lite<Owner>` back reference becomes the thin lite it is declared as — what Signum's
            // virtual MList holds (`BackReference = owner.ToLite()`) and what a retrieved row has. Left as the
            // entity, a row saved on its own later (`position.save()`) dragged its whole owner into the save set:
            // a stale copy of it, which failed with a concurrency error once the database had moved on.
            for (const owner of saveSet)
                relinkOwnedChildrenAsLites(owner);

            // Commit-time re-baseline: every saved row now matches the database.
            for (const e of saveSet)
                cleanModified(e);
        });
    }
}

// Deletes the rows of an existing owner's collections that are no longer present — the
// children a `save()` dropped from a `T[]` field. The owner's snapshot (its clean baseline)
// holds each collection as the ordered id-list that was in the database; anything in that list
// whose id isn't among the current elements is an orphan. The child table + FK come from the
// schema's FieldEntityArray, so an emptied collection (no live element to read a ctor off) is
// handled too. A new owner (no snapshot) has no prior rows, so there is nothing to remove.
async function deleteCollectionOrphans(owner: Entity): Promise<void> {
    const snapshot = owner._snapshot;
    // A real projection is needed to know the prior collection id-lists. The `true`
    // sentinel (fresh / deserialized-modified) and `undefined` (no baseline) both mean
    // there are no known prior rows to orphan — nothing to remove.
    if (snapshot == null || snapshot === true) return;

    const table = Connector.current().schema.table(owner.getType());
    const orphans: { type: Type<Entity>; ids: PrimaryKey[] }[] = [];

    // Walks the schema's field map beside the live values and the matching slice of the
    // snapshot. Recursing through FieldEmbedded is what covers a collection declared INSIDE an
    // embedded: the embedded is flattened onto this row, so its rows are this owner's rows —
    // and when the embedded itself was CLEARED (`container` null, snapshot still holding its
    // id-list) every row it held is an orphan, which is the branch that makes `x.config = null`
    // sweep the collection with it.
    const collect = (value: unknown, fields: { [name: string]: EntityField }, snap: unknown): void => {
        if (snap == null || typeof snap !== "object") return;
        const snapshot = snap as Record<string, unknown>;
        const container = value as Record<string, unknown> | undefined | null;
        for (const [name, ef] of Object.entries(fields)) {
            const current = container == null ? undefined : container[name];
            if (ef.field instanceof FieldEmbedded) {
                collect(current, ef.field.embeddedFields, snapshot[name]);
                continue;
            }
            if (!(ef.field instanceof FieldEntityArray)) continue;

            const oldIds = snapshot[name];
            if (!Array.isArray(oldIds) || oldIds.length === 0) continue;

            const live = new Set<unknown>(
                (Array.isArray(current) ? current : [])
                    .filter((c): c is Entity => c instanceof Entity)
                    .map(c => c.id));
            const removed = oldIds.filter((id): id is PrimaryKey => id != null && !live.has(id));
            if (removed.length > 0)
                orphans.push({ type: ef.field.childType, ids: removed });
        }
    };

    collect(owner, table.fields, snapshot);
    // A mixin's fields are inlined on the instance and flattened into the same snapshot, so
    // its collections are swept the same way (they live in table.mixins, not table.fields).
    for (const mixin of Object.values(table.mixins))
        collect(owner, mixin.fields, snapshot);

    for (const { type, ids } of orphans)
        await deleteRowsByIds(type, ids);
}

// Points each owned child row at its owner and assigns its row order. Reads the
// owner's collection (`T[]`) fields — including those contributed by mixins, via
// forEachField — and, on each element, sets the field flagged @backReference to the
// owner and the field flagged @rowOrder to the element's index. The back-reference
// is set to the owner *entity* (not a snapshot lite) so its live id is read at
// INSERT time, after the owner has been written. Shared with the bulk inserter.
/** After the save: each owned row's `Lite<Owner>` back reference becomes `owner.toLite()` (see the saver). */
function relinkOwnedChildrenAsLites(owner: Entity): void {
    if (owner.id == null)
        return;
    const visit = (m: Entity | EmbeddedEntity): void => forEachField(m, (fi, value) => {
        if (value instanceof EmbeddedEntity) {
            visit(value);
            return;
        }
        if (!fi.array || !Array.isArray(value)) return;

        for (const child of value) {
            if (!(child instanceof Entity)) continue;
            const ti = getTypeInfo(child.constructor);
            if (ti == null) continue;
            for (const cfi of Object.values(ti.fields))
                if (cfi.isBackReference && cfi.lite && (child as unknown as Record<string, unknown>)[cfi.name] === owner)
                    (child as unknown as Record<string, unknown>)[cfi.name] = owner.toLite();
        }
    });
    visit(owner);
}

export function wireOwnedChildren(owner: Entity): void {
    // Recurses through embeddeds (which are flattened onto this row) but never through a child
    // ENTITY — a child's own collections are wired when the saver reaches it in the save set.
    // The owner stays the entity throughout: an embedded has no id and no toLite(), so a
    // collection declared inside one belongs to the entity that holds the embedded.
    const visit = (m: Entity | EmbeddedEntity): void => forEachField(m, (fi, value) => {
        if (value instanceof EmbeddedEntity) {
            visit(value);
            return;
        }
        if (!fi.array || !Array.isArray(value)) return;

        value.forEach((child, index) => {
            if (!(child instanceof Entity)) return;
            const ti = getTypeInfo(child.constructor);
            if (ti == null) return;
            for (const cfi of Object.values(ti.fields)) {
                if (cfi.isBackReference)
                    (child as unknown as Record<string, unknown>)[cfi.name] = owner;
                else if (cfi.isRowOrder)
                    (child as unknown as Record<string, unknown>)[cfi.name] = index;
            }
        });
    });

    visit(owner);
}

