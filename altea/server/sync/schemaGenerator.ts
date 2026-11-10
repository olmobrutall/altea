import { Connector } from '../connection/connector';
import { SchemaName } from '../schema/objectName';
import type { Schema } from '../schema/schema';
import { FullTextTableIndex, VectorTableIndex } from '../schema/tableIndex';
import { SqlPreCommand, SqlPreCommandSimple, Spacing } from './sqlPreCommand';
import { getBoundEnum, enumEntityMembers } from '../../data/enumEntity';
import type { EnumEntity } from '../../data/enumEntity';
import { newInstance } from '../../data/entity';
import type { Type } from '../../data/entity';
import { insertManySqlSync } from '../save';
import { simplifyDiffEnums } from './schemaSynchronizer';

// Builds the database-creation script from an in-memory Schema. Mirrors Signum's
// SchemaGenerator, scoped to what the current schema model supports: named
// schemas, CREATE TABLE, and foreign keys. (Enum side-tables, the Type table,
// indexes, and system-versioning are not modelled yet, so their generation
// steps are intentionally absent.)
//
// Each step reads the dialect-specific SqlBuilder from the ambient
// Connector.current(), so a connector must be active when generationScript()
// runs (set Connector.default or wrap in Connector.withConnector).

// Signum's SchemaGenerator.SnapshotIsolation: a SQL Server database is generated with snapshot isolation
// allowed AND made the default for READ COMMITTED, so a reader never waits on another connection's
// uncommitted rows — a cache that reloads on its own connection inside a seeding transaction would
// otherwise block until it times out. Postgres needs nothing (MVCC already reads that way). FIRST, as in
// Signum.
//
// Divergences, mechanics only (the database ends in the same state):
//  - `ALTER DATABASE CURRENT`, because altea's Connector exposes no database name;
//  - `WITH ROLLBACK IMMEDIATE` on the statement that needs exclusive access, where Signum brackets both with
//    SET SINGLE_USER / MULTI_USER — a pooled connector may run the next statement on another connection,
//    which SINGLE_USER would lock out;
//  - always emitted: a generation is a fresh database, and both statements are idempotent, so Signum's
//    "already on?" query (a generating handler here is synchronous) is not needed.
// The SYNCHRONIZING half is not ported: ALTER DATABASE cannot run in a transaction, and a sync script is
// applied in one (see port/port.md).
export function createSnapshotIsolationScript(_schema: Schema): SqlPreCommand | undefined {
    if (Connector.current().sqlBuilder.isPostgres)
        return undefined;
    return SqlPreCommand.combine(Spacing.Simple,
        new SqlPreCommandSimple("ALTER DATABASE CURRENT SET ALLOW_SNAPSHOT_ISOLATION ON;"),
        new SqlPreCommandSimple("ALTER DATABASE CURRENT SET READ_COMMITTED_SNAPSHOT ON WITH ROLLBACK IMMEDIATE;"));
}

// CREATE EXTENSION IF NOT EXISTS "vector" when the schema has any vector column (Signum's
// SchemaGenerator extension step). Postgres only — SQL Server's VECTOR type needs no extension.
// Runs before CREATE TABLE so the `vector` type + operators exist when the columns are created.
export function createExtensionsScript(schema: Schema): SqlPreCommand | undefined {
    const sqlBuilder = Connector.current().sqlBuilder;
    if (!sqlBuilder.isPostgres)
        return undefined;
    const hasVector = [...schema.tables.values()].some(t => Object.values(t.columns).some(c => c.dbType.postgres === 'vector'));
    return hasVector ? sqlBuilder.createExtension('vector') : undefined;
}

// CREATE SCHEMA for every distinct non-default schema referenced by a table.
export function createSchemasScript(schema: Schema): SqlPreCommand | undefined {
    const sqlBuilder = Connector.current().sqlBuilder;

    const seen = new Set<string>();
    const schemas: SchemaName[] = [];
    for (const table of schema.tables.values()) {
        const sn = table.name.schema;
        if (sn.name !== '' && !seen.has(sn.name)) {
            seen.add(sn.name);
            schemas.push(sn);
        }
    }

    return SqlPreCommand.combine(Spacing.Simple, ...schemas.map(sn => sqlBuilder.createSchema(sn)));
}

// CREATE TABLE for every table, then ALTER TABLE ADD FOREIGN KEY for every FK.
// Tables come first as a block so all of them exist before any FK references
// them (handles self- and mutual references).
export function createTablesScript(schema: Schema): SqlPreCommand | undefined {
    const sqlBuilder = Connector.current().sqlBuilder;
    const tables = [...schema.tables.values()];

    const createTables = SqlPreCommand.combine(Spacing.Double, ...tables.map(t => sqlBuilder.createTableSql(t)));
    const foreignKeys = SqlPreCommand.combine(Spacing.Double, ...tables.map(t => sqlBuilder.alterTableForeignKeys(t)));

    // Postgres system-versioning: after the main tables (and FKs), install the generic
    // versioning() function once, then a `(LIKE main)` history table + a one-liner trigger per
    // versioned table. SQL Server handles all of this natively via WITH SYSTEM_VERSIONING (in
    // createTableSql), so this block is Postgres-only.
    let versioning: SqlPreCommand | undefined;
    if (sqlBuilder.isPostgres) {
        const versioned = tables.filter(t => t.systemVersioned != null);
        if (versioned.length > 0) {
            versioning = SqlPreCommand.combine(Spacing.Double,
                // Any versioned table's flag IS the schema's (SchemaBuilder stamps every table from the
                // same setting); the function itself is schema-wide.
                sqlBuilder.createVersioningFunction(versioned[0].legacyMode),
                ...versioned.map(t => sqlBuilder.createHistoryTableSql(t)),
                ...versioned.map(t => sqlBuilder.createVersioningTrigger(t)));
        }
    }

    return SqlPreCommand.combine(Spacing.Triple, createTables, foreignKeys, versioning);
}

// CREATE INDEX for every table's indexes (the automatic FK indexes + @index/@uniqueIndex +
// withIndex). Runs after CREATE TABLE + FOREIGN KEY so the indexed columns exist.
export function createIndicesScript(schema: Schema): SqlPreCommand | undefined {
    const sqlBuilder = Connector.current().sqlBuilder;
    const tables = [...schema.tables.values()];

    // SQL Server: every full-text index lives in a FULLTEXT CATALOG that must exist before the
    // index is created (Signum's SchemaSynchronizer.createFullTextCatallogs). Postgres has none.
    let catalogs: SqlPreCommand | undefined;
    if (!sqlBuilder.isPostgres) {
        const names = new Set<string>();
        for (const t of tables)
            for (const ix of t.indexes)
                if (ix instanceof FullTextTableIndex)
                    names.add(ix.sqlServer.catalogName);
        catalogs = SqlPreCommand.combine(Spacing.Simple, ...[...names].map(n => sqlBuilder.createFullTextCatalog(n)));
    }

    // Vector indexes are skipped where the database doesn't support creating them (SQL Server's
    // preview DiskANN index) — the column is still created and distance queries work without it.
    const supportsVectorIndexes = Connector.current().supportsVectorIndexes;
    const cmds = tables.flatMap(t => t.indexes
        .filter(ix => supportsVectorIndexes || !(ix instanceof VectorTableIndex))
        .map(ix => sqlBuilder.createIndex(ix)));
    return SqlPreCommand.combine(Spacing.Simple, catalogs, ...cmds);
}

// INSERT one row per member into each EnumEntity<T> table. Runs after the tables
// (and FKs) exist; enum tables have no incoming FK so order among them is free.
//
// Every table gets full rows: Signum's EnumLogic generates through InsertSqlSync, the same insert its
// sync uses, so a mixin's columns (filled by the app, e.g. a NOT NULL nice-name column) and whatever a
// `simplifyDiffEnums` hook adjusts are written at generation too — as multi-row INSERTs per table
// (insertManySqlSync), with or without mixins.
export function createEnumValuesScript(schema: Schema): SqlPreCommand | undefined {
    const cmds = [...schema.tables.values()].map(t => {
        const enumObject = getBoundEnum(t.type);
        if (enumObject == null)
            return undefined;
        const members = enumEntityMembers(enumObject);
        const enumCtor = t.type as Type<EnumEntity>;
        const should = members.map(m => {
            const e = newInstance(enumCtor);
            e.id = m.id;
            e.name = m.name;
            return e;
        }).toMap(e => e.name);
        for (const simplify of simplifyDiffEnums)
            simplify(t, should, new Map());
        return insertManySqlSync(t, [...should.values()]);
    });
    return SqlPreCommand.combine(Spacing.Double, ...cmds);
}

// Seeds a schema's `generating` event with the default steps. Called from the
// Schema constructor so every schema can produce a generation script once a
// connector is active. Apps may push extra handlers (e.g. seed data) afterwards.
export function installDefaultGenerating(schema: Schema): void {
    // Each handler takes the schema as its argument (GeneratingHandler), so they
    // can be registered directly rather than wrapped in schema-capturing closures.
    schema.generating.push(createSnapshotIsolationScript, createExtensionsScript, createSchemasScript, createTablesScript, createIndicesScript, createEnumValuesScript);
}
