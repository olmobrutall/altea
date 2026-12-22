import { Entity, EmbeddedEntity } from '../data/entity';
import type { Type, PrimaryKey, BaseEntity } from '../data/entity';
import { TypeLogic, type TypeCaches } from './typeLogic';
import { getTypeInfo } from '../data/reflection';
import { referenceKey, forEachField } from '../data/changes';
import { Lite } from '../data/lite';
import { Connector } from './connection/connector';
import { normalizeScalar } from './normalizeScalar';
import { Clock } from '../data/utils/clock';
import type { IColumn } from './schema/column';
import type { Table } from './schema/table';
import {
    Field,
    FieldValue,
    FieldEnum,
    FieldRowVersion,
    FieldPrimaryKey,
    FieldReference,
    FieldImplementedBy,
    FieldImplementedByAll,
    FieldEmbedded,
    FieldEntityArray,
} from './schema/field';
import { SqlPreCommand, SqlPreCommandSimple, SqlPreCommandPostgresDoBlock, Spacing, type SqlParameter } from './sync/sqlPreCommand';
import { table as tableQuery } from './table';
import type { Quoted } from 'quote-transformer/quoted';
import { CultureInfo } from '../data/utils/cultureInfo';

// Low-level, single-row persistence: the SQL that writes ONE entity's row. The
// graph orchestration (ordering, cascade of owned child rows, change detection,
// integrity, transaction, re-baselining) lives in ./saver, which calls these. They
// read the active database from the ambient connector (Connector.current()), find
// the entity's Table in that connector's schema, and emit parameterized,
// dialect-aware SQL (RETURNING vs OUTPUT for the new id).
//
// Scope (matches the schema model): value/enum/version columns, single & embedded
// references, and @implementedBy. @implementedByAll writes its id but can only
// approximate the type discriminator as the clean type *name* (there is no Type
// table yet to map it to an int). Child arrays (@backReference) carry no columns of
// their own here — ./saver persists them as their own rows.

export interface ColumnValue {
    column: IColumn;
    value: unknown;
}

// The entities whose foreign keys must be written as NULL on this row because they are
// not saved yet — the back-edge targets of a save-time reference cycle (Signum's
// `Forbidden`). A later UPDATE pass fills them once those targets have ids. Empty for
// the common acyclic case.
export type Forbidden = ReadonlySet<Entity>;
const NO_FORBIDDEN: Forbidden = new Set<Entity>();

// INSERTs a single new entity. Thin wrapper over the batched path.
export function insertEntityRow(entity: Entity, forbidden: Forbidden = NO_FORBIDDEN): Promise<void> {
    return insertEntityRows([entity], [forbidden]);
}

// INSERTs a group of new entities of the SAME table in multi-row statements
// (`INSERT INTO t (cols) VALUES (…),(…),… `), the Saver's batching win for collections
// (many part-entity rows of one type at the same dependency level). Two modes, decided PER
// ENTITY by whether the database assigns the primary key (a mixed group is split in two):
//   - generated (id == null): omit the PK column and read the DB-assigned ids back (see
//     buildInsertMany's "readIds" mode for how each id is matched to its entity);
//   - explicit (id already set — a client/UUID/enum key, "without identity"): write the PK
//     in each tuple and skip the read-back.
// The rows are chunked so no statement exceeds the dialect's parameter / row limits
// (rowsPerStatement). Every chunk runs on the ambient connection, so the Saver's transaction
// keeps them atomic.
// `forbiddens[i]` is entity i's cycle-deferral set (its FK to a not-yet-saved target is
// NULLed, filled later by the Saver's deferred UPDATE). No pre-compiled parameter builder —
// `collectAssignments` reflects per row, which is negligible next to the round-trip.
export async function insertEntityRows(entities: Entity[], forbiddens?: Forbidden[]): Promise<void> {
    if (entities.length === 0) return;

    // One statement shape per mode: a new entity that already carries its key (an XML import into an
    // identity table, say) cannot share a statement with one whose key the database assigns.
    const generatedIdx: number[] = [];
    const explicitIdx: number[] = [];
    entities.forEach((e, i) => (e.id == null ? generatedIdx : explicitIdx).push(i));
    if (generatedIdx.length > 0 && explicitIdx.length > 0) {
        for (const idx of [generatedIdx, explicitIdx])
            await insertEntityRows(idx.map(i => entities[i]), forbiddens && idx.map(i => forbiddens[i]));
        return;
    }

    const connector = Connector.current();
    const table = connector.schema.table(entities[0].constructor as Type<Entity>);
    const generated = entities[0].id == null;
    const typeCaches = TypeLogic.isLoading ? undefined : await TypeLogic.caches(connector.schema);

    // A new row's version: 0, or in legacy mode Signum's `entity.Ticks = Clock.Now.Ticks`.
    if (table.rowVersion != null) {
        const initial = table.rowVersion.dotNetTicks ? clockTicks() : 0n;
        for (const e of entities)
            e.rowVersion = initial;
    }

    const rows = entities.map((e, i) => {
        const a = collectAssignments(table, e, forbiddens?.[i] ?? NO_FORBIDDEN, typeCaches);
        return generated ? a : [{ column: table.primaryKey.column, value: e.id }, ...a];
    });

    // No non-PK columns + generated id (e.g. an all-defaults table): can't put two
    // `DEFAULT VALUES` in one statement, so fall back to a single-row insert per entity.
    if (generated && rows[0].length === 0) {
        const idColumn = table.primaryKey.column.name;
        for (const e of entities) {
            const back = await buildInsert(table, []).executeQuery();
            const row = back[0] as Record<string, unknown> | undefined;
            e.id = (row?.[idColumn] ?? row?.['id']) as PrimaryKey;
        }
    } else {
        const isPostgres = connector.sqlBuilder.isPostgres;
        const size = rowsPerStatement(isPostgres, rows[0].length);
        for (let start = 0; start < rows.length; start += size) {
            const chunk = rows.slice(start, start + size);
            if (generated) {
                const result = await buildInsertMany(table, chunk, "readIds").executeQuery() as Record<string, unknown>[];
                const ids = readGeneratedIds(table, result, chunk.length, isPostgres);
                ids.forEach((id, i) => entities[start + i].id = id);
            } else {
                await buildInsertMany(table, chunk, "explicit").executeNonQuery();
            }
        }
    }

    for (const e of entities)
        e.isNew = false;
}

/**
 * Signum's `Clock.Now.Ticks`: the .NET `DateTime.Ticks` of the clock's wall time — 100 ns units since
 * 0001-01-01. The version a LEGACY-mode save writes, so a row stays comparable with one a Signum
 * application saved (~6.4e17, past 2^53, hence a bigint).
 */
export function clockTicks(): bigint {
    return DOTNET_EPOCH_TICKS + Clock.now.toZonedDateTime("UTC").epochNanoseconds / 100n;
}

/** `DateTime(1970, 1, 1).Ticks`. */
const DOTNET_EPOCH_TICKS = 621355968000000000n;

// UPDATEs an existing entity in place. Enforces optimistic concurrency when the
// table has a version column: the row is written with the next version (old + 1; in legacy
// mode Signum's Clock.Now.Ticks) guarded by `WHERE id = ? AND version = old`, so a row
// modified or deleted by someone else since this entity was retrieved matches zero rows and
// raises ConcurrencyException.
export async function updateEntityRow(entity: Entity, forbidden: Forbidden = NO_FORBIDDEN): Promise<void> {
    const connector = Connector.current();
    const table = connector.schema.table(entity.getType());
    const typeCaches = TypeLogic.isLoading ? undefined : await TypeLogic.caches(connector.schema);
    const assignments = collectAssignments(table, entity, forbidden, typeCaches);

    if (table.rowVersion == null) {
        await buildUpdate(table, assignments, entity.id).executeNonQuery();
        return;
    }

    const oldVersion = entity.rowVersion ?? 0n;
    const newVersion = nextVersion(table.rowVersion, oldVersion);
    for (const a of assignments)
        if (a.column === table.rowVersion.column) a.value = newVersion;

    const affected = await buildUpdate(table, assignments, entity.id, {
        column: table.rowVersion.column,
        value: oldVersion,
    }).executeNonQuery();

    if (affected === 0)
        throw new ConcurrencyException(entity);

    entity.rowVersion = newVersion;
}

function nextVersion(field: FieldRowVersion, old: bigint): bigint {
    if (!field.dotNetTicks)
        return old + 1n;

    // Always MOVES, unlike Signum's: a pinned test clock, or two saves within the clock's resolution,
    // would otherwise write the stamp back unchanged and a concurrent writer would go unnoticed.
    const now = clockTicks();
    return now > old ? now : old + 1n;
}

// Raised when an UPDATE's optimistic-concurrency guard matches no row — the entity
// was changed or deleted by another transaction since it was loaded. Port of
// Signum's ConcurrencyException.
export class ConcurrencyException extends Error {
    constructor(public readonly entity: Entity) {
        super(`Concurrency error: ${entity.constructor.name} (id ${String(entity.id)}) was modified or deleted since it was retrieved.`);
        this.name = 'ConcurrencyException';
    }
}

// ---- Synchronization SQL (single row, no execution) ------------------------
//
// The SQL that INSERTs / UPDATEs / DELETEs one row, returned as a SqlPreCommand rather
// than executed. Used by SchemaSynchronizer.synchronizeEnumsScript (Signum's Table.
// InsertSqlSync / UpdateSqlSync / DeleteSqlSync). Unlike insertEntityRow these write the
// primary key EXPLICITLY (enum ids are fixed values, not identity), and cover every
// column — value/enum/reference/embedded AND mixin columns — via collectAssignments, so an
// enum with a mixin syncs its full row.

// INSERT with an explicit primary key + all columns (incl mixins).
export function insertSqlSync(table: Table, entity: Entity): SqlPreCommandSimple {
    const sb = Connector.current().sqlBuilder;
    const assignments: ColumnValue[] = [{ column: table.primaryKey.column, value: entity.id }, ...collectAssignments(table, entity)];
    const cols = assignments.map(a => sb.sqlEscape(a.column.name)).join(', ');
    const values = assignments.map((a, i) => columnPlaceholder(sb.isPostgres, a.column, i)).join(', ');
    return new SqlPreCommandSimple(`INSERT INTO ${sb.objectName(table.name)} (${cols})
VALUES (${values});`, namedParameters(assignments));
}

// INSERT for a table whose PK is DB-assigned (identity) — the TypeEntity system table, seeded
// by TypeLogic.Schema_Generating / synchronized by TypeLogic.Schema_Synchronizing. Unlike
// insertSqlSync it OMITS the primary key (the DB assigns it) and emits no RETURNING/OUTPUT:
// these run as a fire-and-forget batch (the ids are read back afterwards by TypeLogic.load,
// mirroring Signum, which retrieves the TypeEntity rows into its caches). Covers every non-PK
// column (incl mixins) via collectAssignments.
export function insertSqlSyncGenerated(table: Table, entity: Entity): SqlPreCommandSimple {
    const sb = Connector.current().sqlBuilder;
    const assignments = collectAssignments(table, entity);
    const cols = assignments.map(a => sb.sqlEscape(a.column.name)).join(', ');
    const values = assignments.map((a, i) => columnPlaceholder(sb.isPostgres, a.column, i)).join(', ');
    return new SqlPreCommandSimple(`INSERT INTO ${sb.objectName(table.name)} (${cols})
VALUES (${values});`, namedParameters(assignments));
}

// insertSqlSync for MANY rows of one table: explicit primary keys + every column (incl mixins), as
// multi-row `INSERT … VALUES (…),(…)` statements chunked under the dialect's limits. The enum
// generator/synchronizer use it, so an enum table — mixins or not — is seeded in one statement.
export function insertManySqlSync(table: Table, entities: Entity[]): SqlPreCommand | undefined {
    const rows = entities.map(e => [{ column: table.primaryKey.column, value: e.id } as ColumnValue, ...collectAssignments(table, e)]);
    return insertManyScript(table, rows, "explicit");
}

// insertSqlSyncGenerated for MANY rows: the PK is omitted (identity) and the DB must assign the ids
// in the ORDER OF `entities` — symbol / TypeEntity generation relies on that so a fresh database's ids
// are reproducible. See buildInsertMany's "orderedIds" mode for how each dialect guarantees it.
export function insertManySqlSyncGenerated(table: Table, entities: Entity[]): SqlPreCommand | undefined {
    const rows = entities.map(e => collectAssignments(table, e));
    if (rows.length > 0 && rows[0].length === 0)
        return SqlPreCommand.combine(Spacing.Simple, ...entities.map(e => insertSqlSyncGenerated(table, e)));
    return insertManyScript(table, rows, "orderedIds");
}

function insertManyScript(table: Table, rows: ColumnValue[][], mode: InsertManyMode): SqlPreCommand | undefined {
    if (rows.length === 0)
        return undefined;
    const size = rowsPerStatement(Connector.current().sqlBuilder.isPostgres, rows[0].length);
    const chunks: SqlPreCommand[] = [];
    for (let start = 0; start < rows.length; start += size)
        chunks.push(buildInsertMany(table, rows.slice(start, start + size), mode));
    return SqlPreCommand.combine(Spacing.Simple, ...chunks);
}

// UPDATE all non-PK columns (incl mixins) of the row WHERE id = entity.id. No optimistic
// concurrency (enum tables have no version).
//
// Returns UNDEFINED for a CLEAN entity — Signum's Table.UpdateSqlSync bails out on
// `entity.Modified == ModifiedState.Clean`, so a synchronizer's mergeBoth can just copy the expected
// values onto the row it RETRIEVED from the database (see copyRowFields) and let the entity's own
// change tracking decide whether that row needs writing. That is the entire diff: no parallel
// row-image comparison, no record shape mirroring the columns.
//
// `isModifiedSelf()` rather than `isDirty()`: the question is whether THIS row drifted, exactly as
// Signum's `Modified` is the entity's own state and not its graph's.
//
// `where` (Signum's `where` lambda) finds the row by a natural key instead of by its id, which differs
// between databases — see declarePrimaryKeyVariable.
export function updateSqlSync<T extends Entity>(table: Table, entity: T, where?: Quoted<(e: T) => boolean>, comment?: string): SqlPreCommand | undefined {
    if (!entity.isModifiedSelf())
        return undefined;
    const assignments = collectAssignments(table, entity);
    if (where == null)
        return buildUpdate(table, assignments, entity.id).addComment(comment);
    return declarePrimaryKeyVariable(table, entity, where, id =>
        [buildUpdate(table, assignments, entity.id, undefined, id).addComment(comment)]);
}

// DELETE the row WHERE id = entity.id, preceded by whatever the type's PreDeleteSqlSync handlers
// contribute (Signum's Table.DeleteSqlSync, which prepends EntityEvents<T>().OnPreDeleteSqlSync).
// So a module can cascade-delete rows that reference this one before it goes (e.g. OperationLogic
// clearing OperationLogEntity rows for a removed TypeEntity). Returns just the DELETE when no
// handler is registered (combine collapses the undefined pre-command).
export async function deleteSqlSync<T extends Entity>(table: Table, entity: T, where?: Quoted<(e: T) => boolean>, comment?: string): Promise<SqlPreCommand | undefined> {
    const sb = Connector.current().sqlBuilder;
    const idCol = sb.sqlEscape(table.primaryKey.column.name);
    const pre = await Connector.current().schema.entityEvents(entity.getType()).onPreDeleteSqlSync(entity);
    if (where == null) {
        const main = new SqlPreCommandSimple(
            `DELETE FROM ${sb.objectName(table.name)} WHERE ${idCol} = ${placeholder(sb.isPostgres, 0)};`,
            [{ name: "p0", value: entity.id }]).addComment(comment);
        return SqlPreCommand.combine(Spacing.Simple, pre, main);
    }
    return declarePrimaryKeyVariable(table, entity, where, id => [
        pre,
        new SqlPreCommandSimple(`DELETE FROM ${sb.objectName(table.name)} WHERE ${idCol} = ${id};`).addComment(comment),
    ]);
}

// Signum's DeclarePrimaryKeyVariable + BlockIfNecessary: a script variable holding the id of the row
// `where` finds, asserted not null, then `body` (which refers to the row through that variable).
function declarePrimaryKeyVariable<T extends Entity>(table: Table, entity: T, where: Quoted<(e: T) => boolean>,
    body: (id: string) => (SqlPreCommand | undefined)[]): SqlPreCommand {
    const sb = Connector.current().sqlBuilder;
    const select = tableQuery(entity.getType() as Type<T>).filter(where).map(q(e => e.id)).getMainSqlCommand()
        .plainSql().split(/\r?\n/).map(l => l.trim()).join(" ");
    const variable = (sb.isPostgres ? "" : "@") + table.name.name + "_id_" + (++syncVariableCounter);
    const type = sb.getColumnType(table.primaryKey.column);
    const notFound = `${entity.constructor.name} not found`.replace(/'/g, "''");
    if (sb.isPostgres)
        return new SqlPreCommandPostgresDoBlock([`${variable} ${type} := (${select})`], SqlPreCommand.combine(Spacing.Simple,
            new SqlPreCommandSimple(`IF ${variable} IS NULL THEN RAISE EXCEPTION '${notFound}'; END IF;`),
            ...body(variable))!);
    // One leaf: the variable only lives for the batch.
    return new SqlPreCommandSimple(SqlPreCommand.combine(Spacing.Simple,
        new SqlPreCommandSimple(`DECLARE ${variable} ${type} = (${select});`),
        new SqlPreCommandSimple(`IF ${variable} IS NULL THROW 50000, '${notFound}', 1;`),
        ...body(variable))!.plainSql());
}

// ---- Synchronization SQL for an entity WITH its owned rows ------------------
//
// Signum's Table.InsertSqlSync / DeleteSqlSync write the entity's MLists too; here those are the @part
// rows of its `T[]` fields, each in its own table pointing back at the owner. A new owner's id is
// assigned by the database, so when its rows need it the id is captured in a script VARIABLE (SQL
// Server `DECLARE` + SCOPE_IDENTITY(), PostgreSQL a `DO` block with `RETURNING … INTO`) — one statement
// with its values inlined, which runs from a saved .sql file exactly as printed.

let syncVariableCounter = 0;

/**
 * INSERT `entity` and, recursively, its owned rows (back reference and row order wired as the saver
 * does). `ids` gives the SQL expression that stands for a REFERENCED entity with no id yet — a row
 * inserted by another statement of the same script, as a natural-key subquery, say. Only direct
 * references (FieldReference) are resolved through it; any other reference to a new entity throws.
 */
export function insertSqlSyncGraph(entity: Entity, ids: Map<Entity, string> = new Map()): SqlPreCommandSimple {
    const connector = Connector.current();
    const sb = connector.sqlBuilder;
    const declarations: string[] = [];
    const statements: string[] = [];

    const insertRow = (row: Entity): void => {
        const table = connector.schema.table(row.getType());
        const children = wireOwnedRows(row);

        const assignments = collectAssignments(table, row);
        if (row.id != null)
            assignments.unshift({ column: table.primaryKey.column, value: row.id });
        const raw = new Map<IColumn, string>();
        for (const ef of Object.values(table.fields)) {
            const value = ef.getter(row);
            const target = value instanceof Lite ? value.entityOrNull : value;
            if (!(target instanceof Entity) || target.id != null)
                continue;
            const expression = ids.get(target);
            if (expression == null || !(ef.field instanceof FieldReference))
                throw new Error(`insertSqlSyncGraph: ${rawName(table)} references a new ${target.constructor.name} the script has no id for.`);
            raw.set(ef.field.column, expression);
        }

        const params = assignments.filter(a => !raw.has(a.column));
        const cols = assignments.map(a => sb.sqlEscape(a.column.name)).join(', ');
        const values = assignments.map(a => raw.get(a.column) ?? columnPlaceholder(sb.isPostgres, a.column, params.indexOf(a))).join(', ');
        let sql = new SqlPreCommandSimple(`INSERT INTO ${sb.objectName(table.name)} (${cols})\nVALUES (${values})`, namedParameters(params)).plainSql();

        if (row.id == null && children.length > 0) {
            const variable = (sb.isPostgres ? "v" : "@v") + (++syncVariableCounter) + "_" + table.name.name;
            declarations.push(`${variable} ${sb.getColumnType(table.primaryKey.column)}`);
            ids.set(row, variable);
            sql = sb.isPostgres
                ? `${sql}\nRETURNING ${sb.sqlEscape(table.primaryKey.column.name)} INTO ${variable};`
                : `${sql};\nSET ${variable} = SCOPE_IDENTITY();`;
        } else {
            sql += ";";
        }
        statements.push(sql);
        children.forEach(insertRow);
    };
    insertRow(entity);

    if (declarations.length === 0)
        return new SqlPreCommandSimple(statements.join("\n"));
    return new SqlPreCommandSimple(sb.isPostgres
        ? `DO $sync$\nDECLARE ${declarations.join("; ")};\nBEGIN\n${statements.join("\n")}\nEND $sync$;`
        : `DECLARE ${declarations.join(", ")};\n${statements.join("\n")}`);
}

/** INSERT the owned rows of an owner that is already in the database (e.g. after replacing a collection). */
export function insertOwnedRowsSqlSync(owner: Entity): SqlPreCommand | undefined {
    if (owner.id == null)
        throw new Error("insertOwnedRowsSqlSync: the owner has no id — use insertSqlSyncGraph on it instead.");
    return SqlPreCommand.combine(Spacing.Simple, ...wireOwnedRows(owner).map(r => insertSqlSyncGraph(r)));
}

/** DELETE `entity` and its owned rows (as loaded on it), deepest first — the back references have no cascade. */
export async function deleteSqlSyncGraph(entity: Entity): Promise<SqlPreCommand | undefined> {
    const table = Connector.current().schema.table(entity.getType());
    const commands: (SqlPreCommand | undefined)[] = [];
    for (const r of ownedRows(entity))
        commands.push(await deleteSqlSyncGraph(r.row));
    commands.push(await deleteSqlSync(table, entity));
    return SqlPreCommand.combine(Spacing.Simple, ...commands);
}

// The elements of `owner`'s `T[]` collections of @part rows with their positions (through embeddeds,
// as the saver walks them).
function ownedRows(owner: Entity): { row: Entity; index: number }[] {
    const rows: { row: Entity; index: number }[] = [];
    const visit = (m: Entity | EmbeddedEntity): void => forEachField(m, (fi, value) => {
        if (value instanceof EmbeddedEntity)
            visit(value);
        else if (fi.array && Array.isArray(value))
            value.forEach((row, index) => { if (row instanceof Entity) rows.push({ row, index }); });
    });
    visit(owner);
    return rows;
}

// saver's wireOwnedChildren for one owner: point each owned row at it and number it. Returns the rows.
function wireOwnedRows(owner: Entity): Entity[] {
    return ownedRows(owner).map(({ row, index }) => {
        for (const cfi of Object.values(getTypeInfo(row.constructor)?.fields ?? {})) {
            if (cfi.isBackReference)
                (row as unknown as Record<string, unknown>)[cfi.name] = owner;
            else if (cfi.isRowOrder)
                (row as unknown as Record<string, unknown>)[cfi.name] = index;
        }
        return row;
    });
}

const rawName = (table: Table): string => table.type.name;

// Copy every persistent field of the EXPECTED row onto the row RETRIEVED from the database, so the
// retrieved entity's own change tracking (isModifiedSelf, against the snapshot the Retriever took)
// answers "did this row drift?" — the entity IS the comparison. Signum's synchronizers assign the
// drifted members by hand in mergeBoth (`c.Key = s.Key`, `c.CleanName = s.CleanName`, …) before
// calling UpdateSqlSync; altea does it reflection-driven instead, which covers every column a seeded
// row can have — mixin columns included, since altea inlines a mixin's fields onto its owner — and
// cannot fall out of date when a field is added to one of these system entities.
//
// The id is NOT copied (forEachField skips it): a matched row KEEPS its persisted id — it is an FK
// target across the whole database — which is exactly why the RETRIEVED entity, not the expected one,
// is what gets written.
export function copyRowFields<T extends BaseEntity>(current: T, should: T): void {
    forEachField(should, (fi, value) => {
        (current as Record<string, unknown>)[fi.name] = value;
    });
}

// ---- Value extraction ------------------------------------------------------

// Flattens every (non-PK) field's column values for this entity, including mixins. Shared by
// the single/batched insert path and the bulk inserter (Signum's Table.BulkInsertDataRow).
export function collectAssignments(table: Table, entity: Entity, forbidden: Forbidden = NO_FORBIDDEN, typeCaches?: TypeCaches): ColumnValue[] {
    const out: ColumnValue[] = [];

    for (const ef of Object.values(table.fields)) {
        if (ef.field instanceof FieldPrimaryKey)
            continue; // id is handled separately (identity insert / WHERE clause)
        pushFieldValues(ef.field, ef.getter(entity), out, forbidden, typeCaches);
    }

    for (const mixin of Object.values(table.mixins))
        for (const ef of Object.values(mixin.fields))
            pushFieldValues(ef.field, ef.getter(entity), out, forbidden, typeCaches);

    // Pre-saving (Signum's SetToStrField): materialise the display string into the
    // ToStr column so queries can read it without running the JS toString().
    if (table.toStrColumn != null)
        out.push({ column: table.toStrColumn, value: toStrValue(entity) });

    return out;
}

function pushFieldValues(field: Field, value: unknown, out: ColumnValue[], forbidden: Forbidden = NO_FORBIDDEN, typeCaches?: TypeCaches): void {
    // Child arrays (@backReference) live in the child's table — no parent column.
    if (field instanceof FieldEntityArray)
        return;

    // FieldRowVersion / FieldEnum extend FieldValue, so test them first.
    if (field instanceof FieldRowVersion) {
        out.push({ column: field.column, value: value ?? 0n });
        return;
    }
    if (field instanceof FieldEnum) {
        out.push({ column: field.column, value: value == null ? null : String(value) });
        return;
    }
    if (field instanceof FieldValue) {
        out.push({ column: field.column, value: normalizeScalar(value) });
        return;
    }

    // A reference to a not-yet-saved cycle target is written NULL now and filled by the
    // Saver's deferred UPDATE pass (Signum's Forbidden) — treat it as an absent reference.
    if (isForbidden(value, forbidden))
        value = null;

    if (field instanceof FieldReference) {
        out.push({ column: field.column, value: referenceId(value) });
        return;
    }

    if (field instanceof FieldImplementedBy) {
        for (const col of field.implementationColumns) {
            const matches = value != null && entityConstructorOf(value) === col.referenceTable!.type;
            out.push({ column: col, value: matches ? referenceId(value) : null });
        }
        return;
    }

    if (field instanceof FieldImplementedByAll) {
        // Write the id into the column matching the target's PK type; NULL the others.
        const ctor = value == null ? undefined : entityConstructorOf(value);
        const valuePk = ctor == null ? undefined : (getTypeInfo(ctor)?.fields["id"]?.columnOptions?.primaryKey ?? "int");
        for (const col of field.idColumns)
            out.push({ column: col, value: (value != null && col.pkType === valuePk) ? referenceId(value as Lite<Entity> | Entity) : null });
        // The discriminator is the target type's TypeEntity id (Signum's TypeToId) — from the snapshot the
        // saving boundary resolved. The sync-SQL writers (symbol / type / query row synchronizers) pass
        // none because those rows have no @implementedByAll column; one that does must say where its ids
        // come from rather than read an ambient cache that may be cold, or a generation out of date.
        if (value != null && typeCaches == null)
            throw new Error(`Writing the @implementedByAll column '${field.typeColumn.name}' needs the resolved`
                + " TypeCaches — pass them to collectAssignments (await TypeLogic.caches()).");
        out.push({ column: field.typeColumn, value: value == null ? null : typeCaches!.typeToId(entityConstructorOf(value)) });
        return;
    }

    if (field instanceof FieldEmbedded) {
        const present = value != null;
        if (field.hasValue != null)
            out.push({ column: field.hasValue, value: present });
        for (const ef of Object.values(field.embeddedFields))
            pushFieldValues(ef.field, present ? ef.getter(value) : null, out, forbidden, typeCaches);
        return;
    }
}

// The entity a reference value points at (a full Entity, or the entity of a fat Lite),
// or undefined for a null / thin-lite reference. Used to test cycle membership.
function referencedEntity(value: unknown): Entity | undefined {
    if (value instanceof Lite) return value.entityOrNull ?? undefined;
    if (value instanceof Entity) return value;
    return undefined;
}

function isForbidden(value: unknown, forbidden: Forbidden): boolean {
    if (forbidden.size === 0) return false;
    const e = referencedEntity(value);
    return e != null && forbidden.has(e);
}

// The primary-key id behind a reference (full Entity or Lite). Delegates to the
// shared helper so the save path and the snapshot projection agree — notably on
// fat lites of new entities, whose live id is read rather than the null captured
// at lite creation.
function referenceId(value: unknown): PrimaryKey | null {
    if (value == null)
        return null;
    if (value instanceof Lite)
        return value.entityOrNull?.id ?? value.id ?? null;
    if (value instanceof Entity)
        return value.id ?? null;
    return null;
}

function entityConstructorOf(value: unknown): Type<Entity> {
    if (value instanceof Lite) return value.entityType;
    return (value as object).constructor as Type<Entity>;
}

// ---- SQL building ----------------------------------------------------------

function placeholder(isPostgres: boolean, index: number): string {
    return isPostgres ? `$${index + 1}` : `@p${index}`;
}

// The placeholder for a value written INTO a column. Parameters are bound untyped, so the SQL Server driver
// sends a JS null as nvarchar, and SQL Server refuses to convert nvarchar to varbinary implicitly, even a
// NULL (a new directory user's PasswordHash). The explicit CAST is allowed, and a no-op for a real buffer.
function columnPlaceholder(isPostgres: boolean, column: IColumn, index: number): string {
    const p = placeholder(isPostgres, index);
    return !isPostgres && column.dbType.isBinary() ? `CAST(${p} AS varbinary(max))` : p;
}

function namedParameters(assignments: ColumnValue[], extra?: { value: unknown }): SqlParameter[] {
    const params: SqlParameter[] = assignments.map((a, i) => ({ name: `p${i}`, value: a.value }));
    if (extra != null)
        params.push({ name: `p${assignments.length}`, value: extra.value });
    return params;
}

function buildInsert(table: Table, assignments: ColumnValue[]): SqlPreCommandSimple {
    const sb = Connector.current().sqlBuilder;
    const tableName = sb.objectName(table.name);
    const idCol = sb.sqlEscape(table.primaryKey.column.name);

    if (assignments.length === 0) {
        const sql = sb.isPostgres
            ? `INSERT INTO ${tableName} DEFAULT VALUES RETURNING ${idCol};`
            : `INSERT INTO ${tableName} OUTPUT INSERTED.${idCol} DEFAULT VALUES;`;
        return new SqlPreCommandSimple(sql);
    }

    const cols = assignments.map(a => sb.sqlEscape(a.column.name)).join(', ');
    const values = assignments.map((a, i) => columnPlaceholder(sb.isPostgres, a.column, i)).join(', ');
    const sql = sb.isPostgres
        ? `INSERT INTO ${tableName} (${cols}) VALUES (${values}) RETURNING ${idCol};`
        : `INSERT INTO ${tableName} (${cols}) OUTPUT INSERTED.${idCol} VALUES (${values});`;
    return new SqlPreCommandSimple(sql, namedParameters(assignments));
}

// Per-statement limits for a multi-row INSERT. SQL Server accepts at most 2100 parameters (Signum's
// SchemaSettings.MaxNumberOfParameters keeps 2000) and at most 1000 rows in an INSERT's VALUES list;
// Postgres' wire protocol counts parameters in an Int16 (65535). A row wider than the budget still
// goes alone — no statement can do better.
const SQL_SERVER_MAX_PARAMETERS = 2000;
const SQL_SERVER_MAX_VALUES_ROWS = 1000;
const POSTGRES_MAX_PARAMETERS = 65535;

export function rowsPerStatement(isPostgres: boolean, columnsPerRow: number): number {
    const maxParameters = isPostgres ? POSTGRES_MAX_PARAMETERS : SQL_SERVER_MAX_PARAMETERS;
    const maxRows = isPostgres ? Number.MAX_SAFE_INTEGER : SQL_SERVER_MAX_VALUES_ROWS;
    return Math.max(1, Math.min(maxRows, Math.floor(maxParameters / Math.max(1, columnsPerRow))));
}

// The hidden column that numbers the source rows of an ordered multi-row INSERT (SQL Server only).
const POSITION_COLUMN = "_position";

// - "explicit":   the PK is in each row's values; nothing is read back.
// - "readIds":    the DB assigns the PK and the statement returns each new id with what identifies
//                 its row (readGeneratedIds maps them back).
// - "orderedIds": the DB assigns the PK in row order; nothing is read back (generation scripts).
type InsertManyMode = "explicit" | "readIds" | "orderedIds";

// One multi-row INSERT for a group of same-table rows. Each `rows[k]` is that row's
// column/value list (identical columns and order across rows — collectAssignments is
// deterministic per table). Parameters are flattened p0..pN across all tuples; the caller
// chunks `rows` under rowsPerStatement.
//
// How a generated id is tied to its row:
//   - Postgres: a plain `INSERT … VALUES (…),(…) RETURNING id`. The VALUES rows are inserted, and
//     their identity defaults drawn, in list order, and RETURNING streams them in that order (what
//     Django's bulk_create relies on). The VALUES list must stay DIRECT: inside a sub-select an
//     untyped `$n` resolves to text and no longer converts to the target column.
//   - SQL Server: OUTPUT's order is documented as NOT guaranteed, so "readIds" is EF Core's pattern —
//     a MERGE that never matches (`ON 1 = 0`) over the numbered VALUES, whose OUTPUT can name the
//     SOURCE row's position next to INSERTED.id. "orderedIds" uses `INSERT … SELECT … ORDER BY`,
//     which SQL Server documents as assigning identity values in the ORDER BY order.
function buildInsertMany(table: Table, rows: ColumnValue[][], mode: InsertManyMode): SqlPreCommandSimple {
    const sb = Connector.current().sqlBuilder;
    const tableName = sb.objectName(table.name);
    const idCol = sb.sqlEscape(table.primaryKey.column.name);
    const colNames = rows[0].map(a => sb.sqlEscape(a.column.name));
    const cols = colNames.join(', ');
    // Only a SQL Server statement of SEVERAL generated rows needs the position column; one row has
    // no order to lose, so it stays the plain INSERT … OUTPUT.
    const numbered = !sb.isPostgres && mode !== "explicit" && rows.length > 1;

    const params: SqlParameter[] = [];
    let p = 0;
    const tuples = rows
        .map((assignments, position) => {
            const placeholders = assignments.map(a => {
                params.push({ name: `p${p}`, value: a.value });
                return columnPlaceholder(sb.isPostgres, a.column, p++);
            });
            if (numbered)
                placeholders.push(String(position));
            return `(${placeholders.join(', ')})`;
        })
        .join(', ');

    let sql: string;
    if (sb.isPostgres) {
        // Writing an explicit value into a real identity PK needs OVERRIDING SYSTEM VALUE (GENERATED
        // ALWAYS) — mirrors queryFormatter.visitInsertSelect.
        const identityOverride = mode === "explicit" && table.primaryKey.column.identity;
        sql = `INSERT INTO ${tableName} (${cols})${identityOverride ? ' OVERRIDING SYSTEM VALUE' : ''} VALUES ${tuples}${mode === "readIds" ? ` RETURNING ${idCol}` : ''};`;
    } else if (mode === "explicit") {
        sql = `INSERT INTO ${tableName} (${cols}) VALUES ${tuples};`;
        if (table.primaryKey.column.identity)
            sql = `SET IDENTITY_INSERT ${tableName} ON;\n${sql}\nSET IDENTITY_INSERT ${tableName} OFF;`;
    } else if (!numbered) {
        sql = `INSERT INTO ${tableName} (${cols})${mode === "readIds" ? ` OUTPUT INSERTED.${idCol}` : ''} VALUES ${tuples};`;
    } else {
        const position = sb.sqlEscape(POSITION_COLUMN);
        const source = `(VALUES ${tuples}) AS s (${cols}, ${position})`;
        sql = mode === "readIds"
            ? `MERGE INTO ${tableName} USING ${source} ON 1 = 0\nWHEN NOT MATCHED THEN INSERT (${cols}) VALUES (${colNames.map(c => `s.${c}`).join(', ')})\nOUTPUT INSERTED.${idCol}, s.${position};`
            : `INSERT INTO ${tableName} (${cols})\nSELECT ${colNames.map(c => `s.${c}`).join(', ')} FROM ${source}\nORDER BY s.${position};`;
    }
    return new SqlPreCommandSimple(sql, params);
}

// The ids a "readIds" buildInsertMany returned, in ROW order: as streamed on Postgres, by the
// numbered source position on SQL Server. Throws rather than mis-assign when a row is missing.
function readGeneratedIds(table: Table, result: Record<string, unknown>[], count: number, isPostgres: boolean): PrimaryKey[] {
    const idColumn = table.primaryKey.column.name;
    const idOf = (row: Record<string, unknown>) => (row[idColumn] ?? row['id']) as PrimaryKey;
    if (result.length !== count)
        throw new Error(`INSERT into ${table.name.name} returned ${result.length} ids for ${count} rows.`);
    if (isPostgres || count === 1)
        return result.map(idOf);
    const ids = new Array<PrimaryKey>(count);
    for (const row of result)
        ids[Number(row[POSITION_COLUMN])] = idOf(row);
    return ids;
}

function buildUpdate(
    table: Table,
    assignments: ColumnValue[],
    id: PrimaryKey,
    concurrency?: { column: IColumn; value: unknown },
    idSql?: string,
): SqlPreCommandSimple {
    const sb = Connector.current().sqlBuilder;
    const tableName = sb.objectName(table.name);
    const idCol = sb.sqlEscape(table.primaryKey.column.name);

    // ONE ASSIGNMENT PER LINE, indented — Signum's own UPDATE layout (Schema.Save's sqlUpdatePattern
    // joins the trios with ",\n" after `.Indent(2)`, between a trailing `SET` and a `WHERE` of its own).
    // It earns its keep in a SYNCHRONIZATION SCRIPT, which is read before it is run: a `basics.type` row
    // assigns five columns, and two hundred of those on one line each is a wall nobody can review.
    const sets = assignments
        .map((a, i) => `  ${sb.sqlEscape(a.column.name)} = ${columnPlaceholder(sb.isPostgres, a.column, i)}`)
        .join(',\n');

    const params = namedParameters(assignments, idSql == null ? { value: id } : undefined);
    let where = `${idCol} = ${idSql ?? placeholder(sb.isPostgres, assignments.length)}`;
    if (concurrency != null) {
        where += ` AND ${sb.sqlEscape(concurrency.column.name)} = ${placeholder(sb.isPostgres, assignments.length + 1)}`;
        params.push({ name: `p${assignments.length + 1}`, value: concurrency.value });
    }

    const sql = `UPDATE ${tableName} SET\n${sets}\nWHERE ${where};`;
    return new SqlPreCommandSimple(sql, params);
}

/** Signum's SetToStrField under Schema.ForceCultureInfo: only the UI culture is forced, CurrentCulture stays. */
function toStrValue(entity: BaseEntity): string {
    const force = Connector.current().schema.forceCultureInfo;
    return force == null ? entity.toString() : CultureInfo.withUICulture(force, () => entity.toString());
}
