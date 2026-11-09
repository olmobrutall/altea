import { Entity } from '../data/entity';
import type { Type, PrimaryKey } from '../data/entity';
import { forEachField, cleanModified } from '../data/changes';
import { TypeLogic } from "./typeLogic";
import { collectAssignments } from './save';
import { wireOwnedChildren } from './saver';
import { Connector } from './connection/connector';
import { Transaction } from './connection/transaction';
import { table as queryTable } from './table';

// Port of Signum's BulkInserter (Engine/BulkInserter.cs). The bulk transport is a connector
// primitive (Connector.bulkInsert → SqlBulkCopy on SQL Server, COPY FROM STDIN on Postgres) —
// nothing to do with the graph Saver; BulkInserter only builds the rows and calls it.
//
// A bulk copy does NOT return generated ids (neither SqlBulkCopy nor COPY do), which is why —
// exactly like Signum's BulkInsertQueryIds — inserting a full entity with collections has to
// query the just-inserted rows back and match them to the in-memory entities by a caller-
// supplied UNIQUE KEY, learning the generated ids before the collection rows (which carry the
// owner's id as a back-reference FK) can be inserted.
//
//   - bulkInsertTable(entities): one table only, via the connector. Identity PKs are left to
//     the database (omitted from the copy, not read back); a non-identity PK (uuid/enum) is
//     copied as-is. No collections (Signum's BulkInsertTable).
//   - bulkInsert(entities): the whole entity graph WITHOUT querying ids back (Signum's BulkInsert).
//     Preset ids (Signum's disableIdentity) are copied as-is and owned collections cascade. If the
//     entities have owned collections but database-generated ids, it throws — the collection rows
//     carry the owner id as a back-reference FK, which is unknown until queried back, so use
//     bulkInsertQueryIds instead.
//   - bulkInsertQueryIds(entities, keySelector): Signum's BulkInsertQueryIds. Bulk-copy the main
//     rows on an identity table, query the just-inserted rows back (id > max) and match them to the
//     in-memory entities by `keySelector` (a plain in-memory function returning a unique scalar or
//     tuple) to learn the generated ids, then wire and bulk-copy each collection (one level).

export namespace BulkInserter {
    // Bulk-inserts the rows of a single table (no collections). For an identity table the
    // generated ids are NOT retrieved (use bulkInsertQueryIds when you need them).
    export function bulkInsertTable<T extends Entity>(entities: T[]): Promise<number> {
        return Transaction.create(async () => {
            assertAllNew(entities);
            if (entities.length === 0) return 0;
            await bulkCopyOneTable(entities);
            for (const e of entities) {
                if (e.id != null) e.isNew = false; // known-id (non-identity) rows are now saved
                cleanModified(e);
            }
            return entities.length;
        });
    }

    // Signum's BulkInsert: bulk-insert entities + cascade their owned collections, WITHOUT a
    // query-back. Preset ids (disableIdentity) copy as-is; identity entities are allowed only when
    // they carry no populated owned collection (their generated ids can't be matched to the
    // collection rows without a key — use bulkInsertQueryIds).
    export function bulkInsert<T extends Entity>(entities: T[]): Promise<number> {
        return Transaction.create(async () => {
            assertAllNew(entities);
            if (entities.length === 0) return 0;

            const generated = entities[0].id == null;
            if (generated && hasPopulatedOwnedCollections(entities))
                throw new Error(
                    `bulkInsert of ${entities[0].constructor.name}: the entities have owned collections (MList) but ` +
                    `database-generated ids. Use bulkInsertQueryIds(entities, keySelector) to query the ids back, or ` +
                    `preset entity.id before calling.`);

            await bulkCopyOneTable(entities);
            for (const e of entities) e.isNew = false;
            await insertOwnedCollections(entities);
            for (const e of entities) cleanModified(e);
            return entities.length;
        });
    }

    // Signum's BulkInsertQueryIds: bulk-copy the main (identity) rows, query them back to learn the
    // generated ids (matched by `keySelector`), then cascade the owned collections. `keySelector`
    // must return a value unique per entity; it is ignored for preset-id (non-identity) entities.
    export function bulkInsertQueryIds<T extends Entity>(entities: T[], keySelector: (e: T) => unknown): Promise<number> {
        return Transaction.create(() => bulkInsertGraph(entities, keySelector));
    }
}

async function bulkInsertGraph<T extends Entity>(entities: T[], keySelector: (e: T) => unknown): Promise<number> {
    assertAllNew(entities);
    if (entities.length === 0) return 0;

    const connector = Connector.current();
    const ctor = entities[0].constructor as Type<T>;
    const table = connector.schema.table(ctor);

    // "generated" = the database assigns the PK (entities came in id-less). Query-back only
    // makes sense then, and only for a numeric identity PK (id > maxBefore isolates the new
    // rows); a DB-defaulted UUID can't be matched that way, so require its id up front.
    const generated = entities[0].id == null;
    if (generated && !table.primaryKey.column.identity)
        throw new Error(
            `bulkInsertQueryIds of ${ctor.name}: database-generated non-identity keys (e.g. UUID) are not supported; assign ids before bulk-inserting.`);

    // The largest existing id, so the post-copy query only reads back the rows we just added
    // (Signum's GetFilterAutomatic: a => a.Id > max).
    const maxBefore = generated ? ((await queryTable(ctor).max(a => a.id as number)) ?? 0) : 0;

    await bulkCopyOneTable(entities);

    if (generated)
        await assignIdsByKey(entities, ctor, keySelector, maxBefore);

    for (const e of entities)
        e.isNew = false;

    await insertOwnedCollections(entities);

    for (const e of entities)
        cleanModified(e);

    return entities.length;
}

// Cascade the owned collections (Signum's BulkInsertMLists): now that the owners carry ids, wire
// each child (back-reference FK to the owner + @rowOrder) and bulk-copy them grouped by child table.
// One level — a child's own id is never needed, so it is not queried back.
async function insertOwnedCollections(entities: Entity[]): Promise<void> {
    for (const e of entities)
        wireOwnedChildren(e);

    const childrenByType = new Map<Type<Entity>, Entity[]>();
    for (const e of entities)
        forEachField(e, (fi, value) => {
            if (!fi.array || !Array.isArray(value)) return;
            for (const child of value)
                if (child instanceof Entity) {
                    let group = childrenByType.get(child.getType());
                    if (group == null) { group = []; childrenByType.set(child.getType(), group); }
                    group.push(child);
                }
        });

    for (const group of childrenByType.values()) {
        await bulkCopyOneTable(group);
        for (const c of group) {
            c.isNew = false;
            cleanModified(c);
        }
    }
}

// True if any entity carries a non-empty owned entity-collection (an MList). Used to reject an
// identity bulkInsert whose collection rows would need the owner's generated id.
function hasPopulatedOwnedCollections(entities: Entity[]): boolean {
    for (const e of entities) {
        let found = false;
        forEachField(e, (fi, value) => {
            if (fi.array && Array.isArray(value) && value.length > 0 && value[0] instanceof Entity)
                found = true;
        });
        if (found) return true;
    }
    return false;
}

// Queries the rows inserted by this bulk copy (id > maxBefore) and assigns each entity its
// generated id by matching `keySelector`, run in memory on both the queried rows and the
// entities — so the selector needs no query translation, just to be derived from persisted
// columns. Signum's BulkInsertQueryIds.
async function assignIdsByKey<T extends Entity>(
    entities: T[], ctor: Type<T>, keySelector: (e: T) => unknown, maxBefore: number,
): Promise<void> {
    const inserted = await queryTable(ctor).filter(a => (a.id as number) > maxBefore).toArray() as T[];

    const byKey = new Map<string, PrimaryKey>();
    for (const row of inserted)
        byKey.set(JSON.stringify(keySelector(row)), row.id);

    for (const e of entities) {
        const key = JSON.stringify(keySelector(e));
        const id = byKey.get(key);
        if (id == null)
            throw new Error(`bulkInsert: no inserted ${ctor.name} row matched the key ${key}. The key selector must be unique.`);
        e.id = id;
    }
}

// Builds the column list + row values for one table and hands them to the connector's bulk
// primitive. Identity PKs are DB-generated (omitted); a non-identity PK is provided by the
// entity. Row values come from collectAssignments (already dialect-normalised).
async function bulkCopyOneTable(entities: Entity[]): Promise<void> {
    if (entities.length === 0) return;
    const connector = Connector.current();
    const ctor = entities[0].constructor as Type<Entity>;
    // Signum's EntityEvents<T>.PreBulkInsert — fire before the copy so a module can react to a
    // bulk load of this type. (Signum passes an `inMListTable` flag; altea has no MList table.)
    await connector.schema.entityEvents(ctor).onPreBulkInsert(entities);
    const table = connector.schema.table(ctor);
    // Include the PK column only when the entity carries it (a client/UUID key); a DB-generated
    // identity PK is left out so the database assigns it.
    const includePk = entities[0].id != null;

    const typeCaches = await TypeLogic.caches(connector.schema);
    const assignments = entities.map(e => collectAssignments(table, e, undefined, typeCaches));
    const columns = assignments[0].map(a => a.column);
    const rows = assignments.map(assign => assign.map(a => a.value) as unknown[]);
    if (includePk) {
        columns.unshift(table.primaryKey.column);
        entities.forEach((e, i) => rows[i].unshift(e.id));
    }

    await connector.bulkInsert(connector.sqlBuilder.objectName(table.name), columns, rows);

    // Explicit ids just went into an identity PK (a "disable identity" seed): the bulk copy did NOT
    // advance the identity generator, so re-align it with the rows now present — otherwise the next
    // database-generated insert reuses a low id and collides on the PK. No-op for a non-identity PK.
    if (includePk && table.primaryKey.column.identity)
        await connector.resetIdentitySequence(table);
}

function assertAllNew(entities: Entity[]): void {
    for (const e of entities)
        if (!e.isNew)
            throw new Error(
                `bulkInsert requires new entities; ${e.constructor.name} (id ${String(e.id)}) is not new.`);
}
