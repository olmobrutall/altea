import { Connector } from "../connection/connector";
import type { IColumn } from "../schema/column";
import { ObjectName, SchemaName, DatabaseName } from "../schema/objectName";
import type { Table } from "../schema/table";
import type { Schema } from "../schema/schema";
import type { TableIndex } from "../schema/tableIndex";
import { FullTextTableIndex, VectorTableIndex } from "../schema/tableIndex";
import { AbstractDbType } from "../schema/dbType";
import { guidKeyDefault } from "../schema/schemaBuilder";
import { DiffColumn, DiffSchema, DiffTable, DiffIndex, DiffIndexColumn, SysTableTemporalType } from "./diffModels";
import { SqlBuilder, DefaultConstraint } from "./sqlBuilder";
import { SqlPreCommand, SqlPreCommandSimple, SqlPreCommandWithHistory, Spacing } from "./sqlPreCommand";
import { Synchronizer, Replacements } from "./synchronizer";
import { PrimaryKeyUpdater, type PreRenameMap } from "./primaryKeyUpdater";
import { getDatabaseDescription as getSqlServerDescription } from "./sqlServer/sysTablesSchema";
import { getDatabaseDescription as getPostgresDescription, getSchemaNames as getPostgresSchemaNames } from "./postgres/postgresCatalogSchema";
import "../../data/globals"; // Array.prototype.toMap
import type { EnumEntity } from "../../data/enumEntity";
import { getBoundEnum, enumEntityMembers } from "../../data/enumEntity";
import { insertManySqlSync, updateSqlSync, deleteSqlSync, copyRowFields } from "../save";
import { newInstance } from "../../data/entity";
import type { PrimaryKey, Type } from "../../data/entity";
import { existsTable, commentedError } from "./syncTableRead";
import { Administrator } from "../Administrator";

// The default synchronizing steps (synchronizeSchemasScript / synchronizeTablesScript, exported below)
// are seeded onto Schema.synchronizing by the Schema constructor — automatic, like Signum. They only
// reference Schema as a *type*, so wiring them from schema.ts is cycle-free. synchronizeEnumsScript is
// NOT a step of its own: synchronizeTablesScript calls it before adding the foreign keys, as Signum does.

// Signum's `SchemaSynchronizer.SimplifyDiffTables` — the chance to EDIT the database description before
// it is diffed against the model. It runs after the history tables are lifted out and before anything
// asks a question about the result, so a handler that removes a table or a column removes it from the
// whole downstream sync: no rename prompt, no DROP, no index or foreign-key follow-up.
//
// What it is FOR is a column the model deliberately does not have and the database is not wrong to keep.
// The synchronizer's default answer to an unmatched database column is "offer it as a rename, else drop
// it", and both are wrong there: a rename is a guess (the candidates are sorted by string distance, so
// an unrelated column wins), and a drop deletes data over a difference of MODEL. eastwind's legacy mode
// is the case — pointed at a Southwind database, whose ApplicationConfiguration stores settings altea
// derives instead of storing.
//
// An ARRAY where Signum has a single Action: several modules may each know about their own tables, and
// altea spells every other sync seam this way (Schema.synchronizing, Administrator.afterSynchronize).
// Signum's sibling `IgnoreTable` has no counterpart — a handler here can delete a key from the map.
export const simplifyDiffTables: ((databaseTables: Map<string, DiffTable>) => void)[] = [];

// Port of Signum's Engine/Sync/SchemaSynchronizer.SynchronizeTablesScript, scoped to the
// lean synchronizer: schemas/tables/columns/foreign keys. The huge feature set Signum also
// handles here — system-versioning/temporal, partitions, full-text, vector & regular
// indexes, statistics, computed/check constraints, multi-database — is omitted (altea's
// schema model has no equivalent yet). Enum-row synchronization is deferred (a freshly
// generated DB already has the seeded rows, so the script is still null; drift detection
// comes later). Divergence: async (altea's IView readers use async query terminals), so this
// returns a Promise.
export async function synchronizeTablesScript(replacements: Replacements): Promise<SqlPreCommand | undefined> {
    const connector = Connector.current();
    const schema = connector.schema;
    const sqlBuilder = connector.sqlBuilder;
    const isPostgres = connector.isPostgres;

    // Model tables keyed by full name (views live in schema.views, not schema.tables, so
    // they are naturally excluded).
    const modelTables = new Map<string, Table>();
    for (const t of schema.tables.values())
        modelTables.set(t.name.toString(), t);

    let databaseTables = isPostgres ? await getPostgresDescription() : await getSqlServerDescription();

    // A system-versioned table's history table (SQL Server auto-creates it via SYSTEM_VERSIONING;
    // Postgres has an explicit `(LIKE main)` copy) exists in the database but is NOT a standalone
    // model table — so drop it from the main diff, else it reads as an "extra" table and gets
    // dropped (Signum's modelTablesHistory). Its columns track the main table's: automatically on
    // SQL Server, and — since Postgres has no native support — via a dedicated history-table drift
    // pass below. Capture the diffed history tables (keyed by history name) and a parallel map of
    // the owning MODEL tables so that pass can diff them; both are Postgres-only.
    const modelTablesHistory = new Map<string, Table>();
    const databaseTablesHistory = new Map<string, DiffTable>();
    for (const t of schema.tables.values()) {
        if (t.systemVersioned == null)
            continue;
        const historyKey = t.systemVersioned.historyTableName.toString();
        if (isPostgres) {
            modelTablesHistory.set(historyKey, t);
            const diffHistory = databaseTables.get(historyKey);
            if (diffHistory != null)
                databaseTablesHistory.set(historyKey, diffHistory);
        }
        databaseTables.delete(historyKey);
    }

    // Signum invokes SimplifyDiffTables here, just before the first question is asked of the diff. It
    // goes one step earlier than Signum's literal position — ahead of the schema-move pairing below —
    // because that pairing is itself a matching decision, and a handler's whole point is that the
    // database rows it removes should take no part in any of them.
    for (const simplify of simplifyDiffTables)
        simplify(databaseTables);

    // ---- Schema MOVES as renames (altea groups tables into per-package schemas; Signum folds a schema
    // change into the table rename). A DB table whose UNQUALIFIED name matches a model table but whose
    // SCHEMA differs (e.g. a table that moved into a per-package schema like "auth"/"basics") is PAIRED with
    // that model table by seeding the table-rename replacement map. The standard rename path (mergeBoth
    // below) then emits ALTER … SET SCHEMA and preserves the data, instead of a drop + create. New schemas
    // were already created (synchronizeSchemasScript, before this step); emptied old schemas are dropped
    // after the table sync (below).
    const dbSchemasWithTables = new Set<string>(); // captured BEFORE the re-key, for the drop pass
    for (const dif of databaseTables.values())
        if (dif.name.schema.name !== "")
            dbSchemasWithTables.add(dif.name.schema.name);

    const modelByBareName = new Map<string, Table[]>();
    for (const t of modelTables.values()) {
        const arr = modelByBareName.get(t.name.name);
        if (arr != null) arr.push(t); else modelByBareName.set(t.name.name, [t]);
    }
    const moveMap = new Map<string, string>(); // old DB key → new model key (a schema-move "rename")
    for (const [dbKey, dif] of databaseTables) {
        if (modelTables.has(dbKey))
            continue; // already matched by the full (schema-qualified) name — not a move
        const candidates = modelByBareName.get(dif.name.name);
        // Only an UNAMBIGUOUS same-name match (exactly one model table with that bare name), whose schema
        // actually differs, is a move — avoids guessing when two schemas share a bare name.
        if (candidates == null || candidates.length !== 1)
            continue;
        const model = candidates[0];
        if (modelTables.has(dif.name.toString()) || model.name.schema.name === dif.name.schema.name)
            continue;
        moveMap.set(dbKey, model.name.toString());
    }
    // Seed keyTables so askForReplacements treats these as (already-answered) renames — no prompt — and
    // applyReplacementsToOld re-keys them to the model, landing them in mergeBoth (move) not create+drop.
    if (moveMap.size > 0) {
        const existing = replacements.tryGetC(Replacements.keyTables);
        if (existing != null) for (const [k, v] of moveMap) existing.set(k, v);
        else replacements.set(Replacements.keyTables, moveMap);
    }

    await replacements.askForReplacements(new Set(databaseTables.keys()), new Set(modelTables.keys()), Replacements.keyTables);
    // Record the INVERSE table-rename map (model-new-name → old-DB-name) — Signum's KeyTablesInverse,
    // read by Synchronizer.useOldTableName so a later step (enum/symbol seeding) reads current rows from the
    // table's pre-rename name (the RENAME DDL is only in the script being generated, not yet applied).
    const tablesRep = replacements.tryGetC(Replacements.keyTables);
    if (tablesRep != null && tablesRep.size > 0) {
        const inverse = new Map<string, string>();
        for (const [oldName, newName] of tablesRep)
            inverse.set(newName, oldName);
        replacements.set(Replacements.keyTablesInverse, inverse);
    }
    databaseTables = replacements.applyReplacementsToOld(databaseTables, Replacements.keyTables);

    // Per-table column renames (Signum's modelTables.JoinDictionaryForeach). Mutates each
    // matched diff table's `columns` in place to apply the learned column replacements.
    for (const [tn, tab] of modelTables) {
        const diff = databaseTables.get(tn);
        if (diff == null)
            continue;
        const key = Replacements.keyColumnsForTable(tn);
        await replacements.askForReplacements(new Set(Object.keys(diff.columns)), new Set(Object.keys(tab.columns)), key);
        diff.columns = applyColumnReplacements(diff.columns, replacements, key);
    }

    // A diff FK's TargetTable, mapped through table renames to the model table name.
    const getNewTableName = (objectName: ObjectName): ObjectName => {
        const name = replacements.apply(Replacements.keyTables, objectName.toString());
        return modelTables.get(name)?.name ?? objectName;
    };

    // ---- PK-type migration pre-rename (Signum's ID_Old) -------------------------------------------
    // A primary-key or foreign-key column whose DB TYPE changed (the common case: int-identity → guid)
    // can't be altered in place with its data intact — the key values must be renumbered and every
    // referencing FK re-pointed. Following Signum, rename each such DB column to `<name>_old` so the column
    // diff below treats the model column as a fresh ADD and the `_old` column as a (delayed) DROP; the
    // PrimaryKeyUpdater then migrates the data by joining on `_old`. (An identity-only change on the SAME
    // type is NOT pre-renamed — it's handled in place by alterColumnChangeIdentity in the column merge.
    // Postgres reports every type "compatible", so the trigger is a real dbType change, not !compatibleTypes.)
    const preRenameMap: PreRenameMap = new Map();
    const preRenameCmds: (SqlPreCommand | undefined)[] = [];
    for (const [tn, tab] of modelTables) {
        const dif = databaseTables.get(tn);
        if (dif == null)
            continue;
        for (const [cn, tabCol] of Object.entries(tab.columns)) {
            const difCol = dif.columns[cn];
            if (difCol == null)
                continue;
            const isPkOrFk = tabCol.primaryKey || tabCol.referenceTable != null;
            if (!isPkOrFk || dbTypeEqualsActive(difCol.dbType, tabCol.dbType, isPostgres))
                continue;
            const oldName = cn + "_old";
            preRenameCmds.push(sqlBuilder.renameColumn(dif.name, cn, oldName));
            difCol.name = oldName;
            delete dif.columns[cn];
            dif.columns[oldName] = difCol;
            let m = preRenameMap.get(tn);
            if (m == null) { m = new Map(); preRenameMap.set(tn, m); }
            m.set(cn, oldName);
        }
    }
    const preRename = SqlPreCommand.combine(Spacing.Double, ...preRenameCmds);

    // The data-migration UPDATEs (populated during the tables pass) run AFTER the new columns exist; the
    // `_old` column drops run after those (Signum's delayedUpdatesFks / delayedDrops).
    // Promises among them: migrating an implementedByAll reference may ASK (PrimaryKeyUpdater).
    const delayedUpdatesFks: (SqlPreCommand | undefined | Promise<SqlPreCommand | undefined>)[] = [];
    const delayedDrops: (SqlPreCommand | undefined)[] = [];
    const pkUpdater = new PrimaryKeyUpdater(isPostgres, sqlBuilder, modelTables, schema);

    // ---- drop foreign keys that changed or whose owner column was removed ----
    const dropForeignKeys = Synchronizer.synchronizeScript(
        Spacing.Double,
        modelTables,
        databaseTables,
        undefined,
        (tn, dif) => SqlPreCommand.combine(Spacing.Simple,
            ...Object.values(dif.columns).map(c => c.foreignKey != null ? sqlBuilder.alterTableDropConstraint(dif.name, c.foreignKey.name) : undefined),
            ...dif.multiForeignKeys.map(fk => sqlBuilder.alterTableDropConstraint(dif.name, fk.name))),
        (tn, tab, dif) => Synchronizer.synchronizeScript(
            Spacing.Simple,
            colMap(tab.columns),
            colMap(dif.columns),
            undefined,
            (cn, colDb) => colDb.foreignKey != null ? sqlBuilder.alterTableDropConstraint(dif.name, colDb.foreignKey.name) : undefined,
            (cn, colModel, colDb) => colDb.foreignKey == null ? undefined :
                (colModel.referenceTable == null || colModel.avoidForeignKey
                    || colModel.referenceTable.name.toString() !== getNewTableName(colDb.foreignKey.targetTable).toString()
                    || !dbTypeEqualsActive(colDb.dbType, colModel.dbType, isPostgres))
                    ? sqlBuilder.alterTableDropConstraint(dif.name, colDb.foreignKey.name)
                    : undefined),
    );

    // ---- drop indexes that changed, or whose column was removed/modified -----
    // Runs before column changes (an index must be dropped before its column can be dropped
    // or altered). Mirrors Signum's dropIndices. Primary-key indexes are excluded (the PK is
    // handled separately); a controlled index (IX_/UIX_/CIX_) that no longer matches the model
    // is dropped and recreated in addIndices.
    const dropIndices = Synchronizer.synchronizeScript(
        Spacing.Double,
        modelTables,
        databaseTables,
        undefined,
        (tn, dif) => SqlPreCommand.combine(Spacing.Simple,
            ...Object.values(dif.indices).filter(ix => !ix.isPrimary).map(ix => dropIndexCmd(sqlBuilder, dif, ix))),
        (tn, tab, dif) => Synchronizer.synchronizeScript(
            Spacing.Simple,
            modelIndexMap(sqlBuilder, tab),
            diffIndexMap(dif),
            undefined,
            // A full-text index (fixed name FULL_TEXT_INDEX) is always altea-owned, so treat it as
            // controlled even though its name lacks the IX_/UIX_/CIX_ prefix.
            (i, dix) => dix.isFullText || dix.isControlledIndex(isPostgres) || dix.columns.some(c => isColumnRemovedOrModified(tab, dif, c, isPostgres))
                ? dropIndexCmd(sqlBuilder, dif, dix)
                : undefined,
            (i, mix, dix) => !dix.indexEquals(dif, mix, isPostgres) ? dropIndexCmd(sqlBuilder, dif, dix) : undefined,
        ),
    );

    // ---- full-text catalogs (SQL Server only; Signum's create/dropFullTextCatallogs) --------
    // A full-text index lives in a FULLTEXT CATALOG, created before the index and dropped after it.
    // Model catalogs come from the model's full-text indexes; the DB's are derived from the
    // full-text indexes actually read back (a catalog in use is always referenced by its index —
    // enough for round-trip; empty orphan catalogs are left alone, a safe divergence from Signum,
    // which reads sys.fulltext_catalogs directly).
    let createFullTextCatalogs: SqlPreCommand | undefined;
    let dropFullTextCatalogs: SqlPreCommand | undefined;
    if (!isPostgres) {
        const modelCatalogs = new Set<string>();
        for (const t of schema.tables.values())
            for (const ix of t.indexes)
                if (ix instanceof FullTextTableIndex)
                    modelCatalogs.add(ix.sqlServer.catalogName);
        if (modelCatalogs.size > 0 && !connector.supportsFullTextSearch)
            throw new Error("The schema declares full-text indexes but the current connector reports no full-text search support.");
        const dbCatalogs = new Set<string>();
        for (const dt of databaseTables.values())
            for (const ix of Object.values(dt.indices))
                if (ix.isFullText && ix.fullTextCatalogName != null)
                    dbCatalogs.add(ix.fullTextCatalogName);
        createFullTextCatalogs = SqlPreCommand.combine(Spacing.Simple, ...[...modelCatalogs].filter(c => !dbCatalogs.has(c)).map(c => sqlBuilder.createFullTextCatalog(c)));
        dropFullTextCatalogs = SqlPreCommand.combine(Spacing.Simple, ...[...dbCatalogs].filter(c => !modelCatalogs.has(c)).map(c => sqlBuilder.dropFullTextCatalog(c)));
    }

    // ---- create / drop / alter tables ---------------------------------------
    // On Postgres a system-versioned table's column changes must also be applied to its explicit
    // `(LIKE main)` history table. Following Signum, the column diff is built ONCE and each command
    // is a SqlPreCommandWithHistory carrying a `normal` (main table) and `history` (history table)
    // variant; `forNormal` feeds the main script here, `forHistory` is collected into
    // `delayedHistoryColumns` and replayed on the history table after the main tables. SQL Server
    // keeps versioning ON and propagates automatically, so it is never built with-history. (Signum
    // additionally forks for its SS disable/enable strong-change path — deferred in altea.)
    const delayedHistoryColumns: (SqlPreCommand | undefined)[] = [];

    const tables = Synchronizer.synchronizeScript(
        Spacing.Double,
        modelTables,
        databaseTables,
        (tn, tab) => sqlBuilder.createTableSql(tab),
        (tn, dif) => sqlBuilder.dropTable(dif), // DiffTable overload: SQL Server disables versioning first
        (tn, tab, dif) => {
            // A matched table whose SCHEMA and/or bare NAME differs from the model is moved/renamed in
            // place (Signum folds a schema change into the rename): move to the new schema first, then
            // rename the bare name if it also changed. Preserves data (vs a create + drop pair).
            const moveSchema = dif.name.schema.name !== tab.name.schema.name
                ? sqlBuilder.alterSchema(dif.name, tab.name.schema) : undefined;
            const nameAfterMove = new ObjectName(dif.name.name, tab.name.schema);
            const bareRename = nameAfterMove.name !== tab.name.name
                ? sqlBuilder.renameTable(nameAfterMove, tab.name.name) : undefined;
            const rename = moveSchema != null || bareRename != null
                ? SqlPreCommand.combine(Spacing.Simple, moveSchema, bareRename) : undefined;

            const changeOwner = isPostgres && schema.executeAs != null && dif.owner != null && schema.executeAs !== dif.owner
                ? sqlBuilder.alterTableChangeOwner(tab.name, schema.executeAs) : undefined;

            // ---- SQL Server versioning transitions (Signum's disable/enable/period machinery) ----
            // A "strong" change (making a column NOT NULL, or an incompatible type) can't be applied
            // while SYSTEM_VERSIONING is ON, so it must be bracketed by disable → change both tables
            // → enable. The same disable/enable brackets a table that stops (or the history table
            // that changes) being versioned. altea sequences these per-table via combine order
            // (Signum uses GoBefore/GoAfter to also order them across tables — deferred).
            const dbVersioned = dif.temporalType === SysTableTemporalType.SystemVersionTemporalTable;
            const historyMismatch = dif.temporalTableName != null && tab.systemVersioned != null
                && dif.temporalTableName.toString() !== tab.systemVersioned.historyTableName.toString();
            const strongChange = !isPostgres && tab.systemVersioned != null && dbVersioned && strongColumnChanges(tab, dif);

            const disableSystemVersioning = !isPostgres && dif.temporalType !== SysTableTemporalType.None
                && (tab.systemVersioned == null || historyMismatch || strongChange)
                ? sqlBuilder.alterTableDisableSystemVersioning(tab.name) : undefined;
            const dropPeriod = !isPostgres && dif.period != null
                && (tab.systemVersioned == null || !dif.period.periodEquals(tab.systemVersioned))
                ? sqlBuilder.alterTableDropPeriod(tab) : undefined;

            // Fork column changes to the history table: on Postgres whenever versioned (the trigger
            // is present); on SQL Server ONLY during a strong change (versioning is temporarily off,
            // so the history table must be altered by hand — otherwise SQL Server auto-propagates).
            const withHistory = strongChange || (isPostgres && tab.systemVersioned != null && dif.versioningTrigger != null);

            // Becoming versioned: the DB has no period, so the period columns don't exist there.
            // They are added (fused with ADD PERIOD) by combinedAddPeriod below, NOT as ordinary
            // columns, so exclude them from the column diff (else it adds them without GENERATED).
            const enablingVersioning = !isPostgres && tab.systemVersioned != null && dif.period == null;
            const modelColumns = enablingVersioning
                ? Object.fromEntries(Object.entries(tab.columns).filter(([, c]) => c.systemVersion == null))
                : tab.columns;

            const columnBoth = Synchronizer.synchronizeScript(
                Spacing.Simple,
                colMap(modelColumns),
                colMap(dif.columns),
                (cn, tabCol) => {
                    const add = alterTableAddColumnDefault(sqlBuilder, tab, tabCol, withHistory);
                    // A pre-renamed PK/FK column: the fresh column was just added (with its guid/identity
                    // default → new key values); register the data cascade + the delayed drop of `_old`.
                    const oldName = preRenameMap.get(tab.name.toString())?.get(cn);
                    if (oldName != null) {
                        const oldDiffCol = dif.columns[oldName];
                        if (tabCol.primaryKey && oldDiffCol != null) {
                            delayedUpdatesFks.push(pkUpdater.updateImplementedByAll(tab, tab.name, tabCol, oldDiffCol.dbType, oldName, replacements));
                            delayedUpdatesFks.push(pkUpdater.updateHistoryTable(tab, tabCol, oldName));
                        } else if (tabCol.referenceTable != null && oldDiffCol != null) {
                            delayedUpdatesFks.push(pkUpdater.updateForeignKeyTypeChanged(tab, tabCol, oldDiffCol, preRenameMap));
                        }
                        delayedDrops.push(sqlBuilder.alterTableDropColumn(tab, oldName, withHistory));
                    }
                    return add;
                },
                (cn, difCol) => {
                    // A pre-renamed `_old` column is dropped by the delayed drop registered in createNew.
                    if ([...(preRenameMap.get(tab.name.toString())?.values() ?? [])].includes(cn))
                        return undefined;
                    return SqlPreCommand.combine(Spacing.Simple,
                        difCol.defaultConstraint?.name != null ? sqlBuilder.alterTableDropConstraint(tab.name, difCol.defaultConstraint.name) : undefined,
                        sqlBuilder.alterTableDropColumn(tab, cn, withHistory));
                },
                (cn, tabCol, difCol) => {
                    // Identity-only change on a type-compatible column — e.g. the Symbol tables (Operation/
                    // Permission/TypeCondition) migrating an EXISTING database to an IDENTITY primary key. A
                    // plain DROP+ADD (below) would discard the existing ids and fail on the FK dependents
                    // ("cannot drop column id … other objects depend on it"). Migrate the identity attribute
                    // in place instead, preserving the values + FKs (Signum solves the same case via its
                    // ID_Old rename + PrimaryKeyUpdater; altea does it natively where the dialect allows).
                    if (difCol.compatibleTypes(tabCol) && difCol.identity !== tabCol.identity && sqlBuilder.isPostgres)
                        return sqlBuilder.alterColumnChangeIdentity(tab, tabCol, difCol, withHistory);

                    if (!difCol.compatibleTypes(tabCol)) {
                        // Incompatible type: drop and recreate the column (with a zero/empty backfill),
                        // forking both to the history table when versioned.
                        const addColumn = withHistory
                            ? new SqlPreCommandWithHistory(
                                alterTableAddColumnDefaultZero(sqlBuilder, tab, tabCol, /* forHistory */ false),
                                alterTableAddColumnDefaultZero(sqlBuilder, tab, tabCol, /* forHistory */ true))
                            : alterTableAddColumnDefaultZero(sqlBuilder, tab, tabCol, /* forHistory */ false);
                        return SqlPreCommand.combine(Spacing.Simple,
                            difCol.defaultConstraint != null ? sqlBuilder.alterTableDropDefaultConstaint(tab.name, difCol.name, difCol.defaultConstraint.name) : undefined,
                            sqlBuilder.alterTableDropColumn(tab, difCol.name, withHistory),
                            addColumn);
                    }

                    const columnEquals = difCol.columnEquals(tabCol, /* ignorePrimaryKey */ true, /* ignoreIdentity */ false, isPostgres);
                    const defaultEquals = difCol.defaultEquals(tabCol);

                    // NOTE: the default-constraint drop/add stay main-only (plain) — Signum forks
                    // the drop too, but altea's system-versioned entities never declare column
                    // defaults, so this branch can't fork in practice (documented divergence).
                    return SqlPreCommand.combine(Spacing.Simple,
                        difCol.name === tabCol.name ? undefined : sqlBuilder.renameColumn(tab, difCol.name, tabCol.name, withHistory),
                        (!columnEquals || !defaultEquals) && difCol.defaultConstraint != null ? sqlBuilder.alterTableDropDefaultConstaint(tab.name, difCol.name, difCol.defaultConstraint.name) : undefined,
                        columnEquals ? undefined : sqlBuilder.alterTableAlterColumn(tab, tabCol, difCol, withHistory),
                        (!columnEquals || !defaultEquals) && tabCol.default != null ? sqlBuilder.alterTableAddDefaultConstraint(tab.name, sqlBuilder.getDefaultConstaint(tab.name, tabCol)!) : undefined);
                },
            );

            const normalColumns = SqlPreCommandWithHistory.forNormal(columnBoth);
            const historyColumns = withHistory ? SqlPreCommandWithHistory.forHistory(columnBoth) : undefined;
            // Postgres replays history-column changes in a delayed pass; SQL Server (strong change,
            // versioning off) alters the history table inline, in the same disabled window.
            let columns = normalColumns;
            if (historyColumns != null) {
                if (isPostgres)
                    delayedHistoryColumns.push(historyColumns);
                else
                    columns = SqlPreCommand.combine(Spacing.Simple, normalColumns, historyColumns);
            }

            // Becoming versioned: add the period columns + PERIOD (fused), then turn versioning ON
            // (SQL Server auto-creates the history table if it doesn't exist).
            const combinedAddPeriod = enablingVersioning ? sqlBuilder.alterTableAddPeriodWithColumns(tab) : undefined;
            const addSystemVersioning = !isPostgres && tab.systemVersioned != null
                && (dif.period == null || dif.temporalTableName == null || historyMismatch || strongChange)
                ? sqlBuilder.alterTableEnableSystemVersioning(tab) : undefined;

            // When the primary key itself migrated type (int→guid), drop the old PK constraint before the
            // column swap and recreate it on the new column after (Signum's dropPrimaryKey / createPrimaryKey).
            const pkMigrated = preRenameMap.get(tab.name.toString())?.has(tab.primaryKey.column.name) ?? false;
            const dropPK = pkMigrated ? sqlBuilder.dropPrimaryKeyConstraint(dif.name, dif.primaryKeyName?.name) : undefined;
            const createPK = pkMigrated ? sqlBuilder.alterTableAddPrimaryKey(tab) : undefined;

            return SqlPreCommand.combine(Spacing.Simple,
                rename, changeOwner, disableSystemVersioning, dropPeriod, dropPK, combinedAddPeriod, columns, createPK, addSystemVersioning);
        },
    );

    // ---- Postgres history tables + versioning triggers -----------------------
    // SQL Server maintains the history table automatically, so both passes are Postgres-only.
    // `historyTables` owns only the history table's own lifecycle — CREATE (LIKE main) when
    // missing, DROP when the model is no longer versioned — mirroring Signum's historyTables pass;
    // its COLUMNS are kept in step by the delayed `forHistory` replay above, not by an independent
    // diff. mergeBoth is a no-op: both maps are keyed by the model history name, so a match means
    // the DB history table already has the right name. A history-table RENAME (which only arises
    // when the entity's own table is renamed) would need the Replacements/RenameOrMove wiring
    // Signum uses to move rows across the old→new name; that is deferred, so an entity-table rename
    // currently recreates the history table (via createNew/removeOld) rather than renaming it.
    const historyTables = !isPostgres ? undefined : Synchronizer.synchronizeScript(
        Spacing.Double,
        modelTablesHistory,
        databaseTablesHistory,
        (hn, tab) => sqlBuilder.createHistoryTableSql(tab),
        (hn, dif) => sqlBuilder.dropTable(dif.name),
        (_hn, _tab, _dif) => undefined,
    );

    // The versioning trigger: create it when the model is versioned but the DB has none, drop it
    // when the model is no longer versioned, and CREATE OR REPLACE it when its stored arguments
    // (the sys_period column, history table, AND — Option C — the column list) drifted from what
    // the model would emit. The args come from the reader's decode of pg_trigger.tgargs; comparing
    // them (Signum compares the parsed history-table name via ParseVersionFunctionParam — altea
    // also compares the column list, which its generic function carries).
    const versioningTriggerChanges = !isPostgres ? undefined : Synchronizer.synchronizeScript(
        Spacing.Double,
        modelTables,
        databaseTables,
        (tn, tab) => tab.systemVersioned != null ? sqlBuilder.createVersioningTrigger(tab) : undefined,
        undefined,
        (tn, tab, dif) => {
            if (tab.systemVersioned == null)
                return dif.versioningTrigger == null ? undefined : sqlBuilder.dropVersioningTrigger(tab.name, dif.versioningTrigger.tgname);
            if (dif.versioningTrigger == null)
                return sqlBuilder.createVersioningTrigger(tab);
            return triggerArgsEqual(dif.versioningTrigger.args, sqlBuilder.versioningTriggerArgs(tab))
                ? undefined
                : sqlBuilder.createVersioningTrigger(tab, /* replace */ true);
        },
    );

    // The generic `versioning()` function every trigger above calls. The GENERATOR emits it once
    // (schemaGenerator), but a table that becomes @systemVersioned in an EXISTING database is reached
    // only through this path — where it was missing, so the trigger referenced a function that did not
    // exist ("function versioning() does not exist"). It is CREATE OR REPLACE, hence unconditionally safe
    // to re-emit whenever any trigger is being written.
    const versioningTriggers = versioningTriggerChanges == undefined ? undefined
        : SqlPreCommand.combine(Spacing.Double,
            sqlBuilder.createVersioningFunction([...modelTables.values()].some(t => t.legacyMode)),
            versioningTriggerChanges);

    const delayedHistory = SqlPreCommand.combine(Spacing.Double, ...delayedHistoryColumns);

    // ---- add foreign keys ----------------------------------------------------
    const addForeignKeys = Synchronizer.synchronizeScript(
        Spacing.Double,
        modelTables,
        databaseTables,
        (tn, tab) => sqlBuilder.alterTableForeignKeys(tab),
        undefined,
        (tn, tab, dif) => Synchronizer.synchronizeScript(
            Spacing.Simple,
            colMap(tab.columns),
            colMap(dif.columns),
            (cn, colModel) => colModel.referenceTable == null || colModel.avoidForeignKey ? undefined :
                sqlBuilder.alterTableAddConstraintForeignKey(tab.name, colModel.name, colModel.referenceTable.name, colModel.referenceTable.primaryKey.column.name),
            undefined,
            (cn, tabCol, difCol) => {
                if (tabCol.referenceTable == null || tabCol.avoidForeignKey)
                    return undefined;

                if (difCol.foreignKey == null
                    || tabCol.referenceTable.name.toString() !== getNewTableName(difCol.foreignKey.targetTable).toString()
                    || !dbTypeEqualsActive(difCol.dbType, tabCol.dbType, isPostgres))
                    return sqlBuilder.alterTableAddConstraintForeignKey(tab.name, tabCol.name, tabCol.referenceTable.name, tabCol.referenceTable.primaryKey.column.name);

                const name = sqlBuilder.foreignKeyName(tab.name.name, tabCol.name);
                return name !== difCol.foreignKey.name.name
                    ? sqlBuilder.renameForeignKey(tab.name, difCol.foreignKey.name, name)
                    : undefined;
            },
        ),
    );

    // ---- add indexes missing in the database (or recreate changed ones) ------
    // Runs after columns/FKs exist. Mirrors Signum's addIndices: a brand-new model table gets
    // all its (non-primary) indexes; for an existing table, an index missing in the DB is
    // created, and one whose columns changed is recreated (a plain rename when only the name
    // differs — but our names are the dictionary keys, so a match here means identical names).
    const addIndices = Synchronizer.synchronizeScript(
        Spacing.Double,
        modelTables,
        databaseTables,
        (tn, tab) => SqlPreCommand.combine(Spacing.Simple,
            ...tab.indexes.map(index => sqlBuilder.createIndex(index))),
        undefined,
        (tn, tab, dif) => Synchronizer.synchronizeScript(
            Spacing.Simple,
            modelIndexMap(sqlBuilder, tab),
            diffIndexMap(dif),
            // An existing table keeps its own primary-key name, which a full-text index is keyed by.
            (i, mix) => sqlBuilder.createIndex(mix, dif.primaryKeyName?.name),
            undefined,
            (i, mix, dix) => !dix.indexEquals(dif, mix, isPostgres) ? sqlBuilder.createIndex(mix, dif.primaryKeyName?.name) : undefined,
        ),
    );

    // Drop schemas emptied by this sync (Signum drops them after the table sync). A named schema that HELD
    // DB tables but is NOT a model schema has had all its tables moved out (or dropped) above, so it is now
    // empty — drop it. The default and DB-internal schemas never appear here (they hold no user tables /
    // aren't named). DROP SCHEMA is RESTRICT (no CASCADE): a schema still holding unrelated objects errors
    // loudly rather than silently cascading.
    const modelSchemaNames = new Set<string>();
    for (const t of modelTables.values())
        if (t.name.schema.name !== "")
            modelSchemaNames.add(t.name.schema.name);
    const dropSchemas = SqlPreCommand.combine(Spacing.Double,
        ...[...dbSchemasWithTables]
            .filter(s => !modelSchemaNames.has(s))
            .map(s => sqlBuilder.dropSchema(new SchemaName(s, new DatabaseName("")))));

    // Order: main tables, then the history tables' own lifecycle, then the delayed history-column replay
    // (targets history tables that now exist), then the trigger re-emit. Finally dropSchemas — after every
    // table has moved/dropped out of the old schemas.
    // PK-type migration order (Signum): rename the changed columns to `_old` FIRST, drop the affected FKs
    // and indexes, do the table/column work (add the new columns, drop+recreate the PK), THEN migrate the
    // data (re-point every FK/IBA/history reference from `_old`), drop the `_old` columns, and finally
    // re-add the foreign keys (on the new column type) and indexes.
    const delayedFkUpdates = SqlPreCommand.combine(Spacing.Double, ...await Promise.all(delayedUpdatesFks));
    const delayedColumnDrops = SqlPreCommand.combine(Spacing.Simple, ...delayedDrops);

    // The enum rows go here, as in Signum's SynchronizeTablesScript: after the tables exist (a new enum table is
    // created above) and BEFORE the foreign keys are added, because existing rows already point to them. A new
    // enum column on a table with rows is filled with 0 (or the default asked for), and a re-created enum table
    // is empty: either way ADD CONSTRAINT fails until the rows are there. Computed after the table diff, so the
    // column replacements it reads the current rows with are already answered.
    const syncEnums = await synchronizeEnumsScript(replacements);

    return SqlPreCommand.combine(Spacing.Triple, preRename, dropForeignKeys, dropIndices, dropFullTextCatalogs, tables, historyTables, delayedHistory, delayedFkUpdates, delayedColumnDrops, versioningTriggers, createFullTextCatalogs, syncEnums, addForeignKeys, addIndices, dropSchemas);
}

// Drop a DB index, routing a SQL Server full-text index to DROP FULLTEXT INDEX (which targets the
// table, not a named index) and everything else to DROP INDEX (Signum's DropIndex FullTextIndex
// branch).
function dropIndexCmd(sqlBuilder: SqlBuilder, dif: DiffTable, ix: DiffIndex): SqlPreCommand {
    return ix.isFullText ? sqlBuilder.dropFullTextIndex(dif.name) : sqlBuilder.dropIndex(dif.name, ix.indexName);
}

// ---- helpers ----------------------------------------------------------------

function colMap(columns: { [name: string]: IColumn } | { [name: string]: DiffColumn }): Map<string, any> {
    return new Map(Object.entries(columns));
}

// The model table's indexes keyed by their computed name (the same name SqlBuilder emits in
// CREATE INDEX), so they align with the DB indexes read by the catalog readers. Uniqueness and
// the WHERE/INCLUDE signature are folded into that name, so a change to either surfaces as a
// key mismatch (drop + create) rather than a merge.
function modelIndexMap(sqlBuilder: SqlBuilder, tab: Table): Map<string, TableIndex> {
    // Where the database can't create vector indexes (SQL Server's preview DiskANN index), exclude
    // them from the diff so the synchronizer neither creates nor manages them — the vector column
    // still exists and distance queries work without an index.
    const supportsVectorIndexes = Connector.current().supportsVectorIndexes;
    const m = new Map<string, TableIndex>();
    for (const ix of tab.indexes) {
        if (!supportsVectorIndexes && ix instanceof VectorTableIndex)
            continue;
        m.set(sqlBuilder.indexName(ix), ix);
    }
    return m;
}

// The DB table's indexes keyed by name, excluding the primary-key index (handled separately).
function diffIndexMap(dif: DiffTable): Map<string, DiffIndex> {
    const m = new Map<string, DiffIndex>();
    for (const [name, ix] of Object.entries(dif.indices))
        if (!ix.isPrimary)
            m.set(name, ix);
    return m;
}

// Whether a DB index column's underlying column was removed from the model, or its type
// changed (so the index must be dropped rather than kept). The DiffIndexColumn carries the DB
// (old) column name; map it through the applied column replacements to the model key, then
// compare (Signum's IsColumnRemovedOrModified).
function isColumnRemovedOrModified(tab: Table, dif: DiffTable, c: DiffIndexColumn, isPostgres: boolean): boolean {
    const newName = dif.columns[c.columnName] != null
        ? c.columnName
        : Object.entries(dif.columns).find(([, v]) => v.name === c.columnName)?.[0];
    if (newName == null)
        return true;
    const tc = tab.columns[newName];
    return tc == null || !dif.columns[newName].columnEquals(tc, /* ignorePrimaryKey */ true, /* ignoreIdentity */ true, isPostgres);
}

// Port of Signum's AlterTableAddColumnDefault (scoped: no Forced/HasValue/PartitionId/Embedded
// paths — altea's columns are plain value / reference / identity-PK / period). Adds a column,
// seeding a temporary default so a NOT NULL column's existing rows are backfilled, then dropping
// it. When `withHistory`, returns a SqlPreCommandWithHistory whose history half retargets the same
// add at the history table — which HAS rows, so the backfill matters there too.
function alterTableAddColumnDefault(sqlBuilder: SqlBuilder, table: Table, column: IColumn, withHistory: boolean): SqlPreCommand {
    const addColumnWithHistory = (): SqlPreCommand => !withHistory
        ? sqlBuilder.alterTableAddColumn(table, column)
        : new SqlPreCommandWithHistory(
            sqlBuilder.alterTableAddColumn(table, column),
            sqlBuilder.alterTableAddColumn(table, column, undefined, /* forHistory */ true));

    if (!needsDefaultValue(column, /* forHistory */ false))
        return addColumnWithHistory();

    const tempDefault = tempDefaultFor(sqlBuilder, column);
    const mainPair = SqlPreCommand.combine(Spacing.Simple,
        sqlBuilder.alterTableAddColumn(table, column, tempDefault),
        sqlBuilder.alterTableDropDefaultConstaint(table.name, column.name, tempDefault.name))!;
    if (!withHistory)
        return mainPair;

    const historyName = table.systemVersioned!.historyTableName;
    const historyPair = SqlPreCommand.combine(Spacing.Simple,
        sqlBuilder.alterTableAddColumn(historyName, column, tempDefault, /* forHistory */ true),
        sqlBuilder.alterTableDropDefaultConstaint(historyName, column.name, tempDefault.name))!;
    return new SqlPreCommandWithHistory(mainPair, historyPair);
}

// Port of Signum's AlterTableAddColumnDefaultZero — the incompatible-type recreate path. Adds the
// column (retargeted to the history table when `forHistory`) with a zero/empty temporary default
// backfilling a NOT NULL column, then drops it.
function alterTableAddColumnDefaultZero(sqlBuilder: SqlBuilder, table: Table, column: IColumn, forHistory: boolean): SqlPreCommand {
    const tableName = forHistory ? table.systemVersioned!.historyTableName : table.name;
    if (!needsDefaultValue(column, forHistory))
        return sqlBuilder.alterTableAddColumn(tableName, column, undefined, forHistory);

    const tempDefault = tempDefaultFor(sqlBuilder, column);
    return SqlPreCommand.combine(Spacing.Simple,
        sqlBuilder.alterTableAddColumn(tableName, column, tempDefault, forHistory),
        sqlBuilder.alterTableDropDefaultConstaint(tableName, column.name, tempDefault.name))!;
}

// Whether adding `column` needs a temporary backfill default (Signum's NeedsDefaultValue, scoped).
// A nullable column never does; an identity or defaulted column needs one only on the history
// table (which has no identity/default of its own but holds rows); everything else (a NOT NULL
// plain column) does.
function needsDefaultValue(column: IColumn, forHistory: boolean): boolean {
    if (column.nullable !== "No")
        return false;
    if (column.identity || column.default != null)
        return forHistory;
    return true;
}

// The DF_TEMP_ zero/empty default used to backfill a new NOT NULL column's existing rows.
function tempDefaultFor(sqlBuilder: SqlBuilder, column: IColumn): DefaultConstraint {
    const defaultValue = defaultValueFor(column.dbType, sqlBuilder.isPostgres);
    return new DefaultConstraint(column.name, "DF_TEMP_" + column.name, sqlBuilder.quote(column.dbType, defaultValue));
}

// Element-wise equality of a DB trigger's decoded args vs the model's expected args (undefined
// DB args ⇒ not equal, so the trigger is re-emitted).
function triggerArgsEqual(dbArgs: string[] | undefined, modelArgs: string[]): boolean {
    return dbArgs != null && dbArgs.length === modelArgs.length && dbArgs.every((v, i) => v === modelArgs[i]);
}

// Signum's StrongColumnChanges: a column change SQL Server rejects while SYSTEM_VERSIONING is ON —
// making a column NOT NULL that the DB has as nullable, or an incompatible type change. Such a
// change must be bracketed by disable/enable versioning (and applied to the history table too).
function strongColumnChanges(tab: Table, dif: DiffTable): boolean {
    for (const [cn, tabCol] of Object.entries(tab.columns)) {
        const difCol = dif.columns[cn];
        if (difCol == null)
            continue;
        if ((tabCol.nullable === "No" && difCol.nullable) || !difCol.compatibleTypes(tabCol))
            return true;
    }
    return false;
}

// A type-appropriate zero/empty default for backfilling a new NOT NULL column.
function defaultValueFor(dbType: AbstractDbType, isPostgres: boolean): string {
    // Postgres' system-versioning PERIOD column is a RANGE, not a timestamp: its zero value is "this
    // version starts now and is still open". Checked FIRST, because the period column's abstract type is
    // `datetime2 / tstzrange` and `isDate()` matches on EITHER dialect name — so a table that becomes
    // @systemVersioned while it already has rows would otherwise get `DEFAULT now()` on a tstzrange
    // column, which Postgres rejects outright ("default expression is of type timestamp with time zone").
    if (isPostgres && dbType.postgres.toLowerCase() === "tstzrange")
        return "tstzrange(now(), null)";
    if (dbType.isBoolean()) return isPostgres ? "false" : "0";
    if (dbType.isNumber()) return "0";
    if (dbType.isString()) return "''";
    if (dbType.isDate()) return isPostgres ? "now()" : "GetDate()";
    // The same generator a GUID key defaults to (Signum routes this branch through `SupportsUuidV7` too),
    // so backfilling an existing table's new guid column does not need a second, different generator —
    // and does not need the uuid-ossp extension on a server that has `uuidv7()`.
    if (dbType.isGuid()) return guidKeyDefault(isPostgres, undefined);
    if (dbType.isTime()) return "'00:00'";
    return "?";
}

// Compare only the active dialect's type name (Signum's AbstractDbType.Equals is single-
// dialect; altea stores both, and a DB-read column only fills the read dialect).
function dbTypeEqualsActive(a: AbstractDbType, b: AbstractDbType, isPostgres: boolean): boolean {
    return isPostgres ? a.postgres === b.postgres : a.sqlServer === b.sqlServer;
}

function applyColumnReplacements(columns: { [name: string]: DiffColumn }, replacements: Replacements, key: string): { [name: string]: DiffColumn } {
    const rep = replacements.tryGetC(key);
    if (rep == null)
        return columns;
    const result: { [name: string]: DiffColumn } = {};
    for (const [name, col] of Object.entries(columns))
        result[rep.get(name) ?? name] = col;
    return result;
}

// ---- schema (CREATE / DROP SCHEMA) sync -------------------------------------

// Port of the schema half of Signum's SynchronizeTablesScript (createSchemas). Creates any
// named (non-default) schema the model needs that the database lacks, and on Postgres hands an
// existing one to Schema.executeAs. Signum's Postgres model keeps the default schema (only SQL
// Server's dbo is a system schema), so with executeAs set `public` is handed over too. (DROP
// SCHEMA of a removed named schema is deferred — it needs the late-ordering Signum gives it within
// the one combined script.)
export async function synchronizeSchemasScript(_replacements: Replacements): Promise<SqlPreCommand | undefined> {
    const connector = Connector.current();
    const sqlBuilder = connector.sqlBuilder;
    const executeAs = connector.isPostgres ? connector.schema.executeAs : undefined;

    const modelSchemas = new Set<string>();
    for (const t of connector.schema.tables.values())
        if (t.name.schema.name !== "" || executeAs != null)
            modelSchemas.add(t.name.schema.name);

    if (modelSchemas.size === 0)
        return undefined; // only the default schema — nothing to create

    const existing = await readSchemas(connector);
    const commands = [...modelSchemas].map(s => {
        const diff = existing.get(s);
        if (diff == null)
            return s === "" ? undefined : sqlBuilder.createSchema(new SchemaName(s, new DatabaseName("")));

        return executeAs != null && diff.owner != null && executeAs !== diff.owner
            ? sqlBuilder.alterSchemaChangeOwner(diff.name, executeAs) : undefined;
    });
    return SqlPreCommand.combine(Spacing.Double, ...commands);
}

async function readSchemas(connector: Connector): Promise<Map<string, DiffSchema>> {
    if (connector.isPostgres)
        return getPostgresSchemaNames();

    const rows = await connector.executeQuery("SELECT name FROM sys.schemas") as { name: string }[];
    return rows.map(r => DiffSchema.create({ schemaName: r.name })).toMap(s => s.name.toString());
}

// ---- enum-row sync (SynchronizeEnumsScript) ---------------------------------

// The enum sync's counterpart of {@link simplifyDiffTables}, and NEW here — Signum has no such seam,
// because it has no second framework to line its enum tables up with. A handler is given one enum
// table with BOTH sides of its row diff and may delete from either: from `current` to hide a database
// row, from `should` to hide a model member, from both to leave the table entirely alone.
//
// It runs before the RENAME question, which is what makes it useful: the synchronizer's answer to a
// member the database spells differently is to offer it as a rename and otherwise delete the row, and
// where the difference is one of MODEL — a member altea named better than the framework it ports from
// — neither is wanted. eastwind's legacy mode is the case (ExceptionOrigin.Backend, where Signum still
// writes Backend_DotNet).
//
// Deleting from ONE side only is the sharp edge: a member left in `should` with its database row
// hidden is an INSERT, which collides on the id the hidden row still occupies. To leave a table alone,
// clear both.
export const simplifyDiffEnums: ((table: Table, should: Map<string, EnumEntity>, current: Map<string, EnumEntity>) => void)[] = [];

// Port of Signum's SchemaSynchronizer.SynchronizeEnumsScript. For every EnumEntity<T> table,
// diff the *rows*: the expected members (from the enum definition) vs the current DB rows,
// producing INSERT / UPDATE / DELETE. NOT a shortcut: it reads and writes EVERY column of the
// enum table (so an enum with a mixin syncs its mixin columns), and it reads the current rows
// tolerant of renamed columns (via the column Replacements the tables step also uses). Row
// renames (a member renamed) are asked via the enum Replacements; a member that changed id is
// re-inserted, its incoming references moved, and the old row deleted.
export async function synchronizeEnumsScript(replacements: Replacements): Promise<SqlPreCommand | undefined> {
    const connector = Connector.current();
    const schema = connector.schema;
    const sqlBuilder = connector.sqlBuilder;
    const commands: (SqlPreCommand | undefined)[] = [];

    for (const table of schema.tables.values()) {
        const enumObject = getBoundEnum(table.type);
        if (enumObject == null)
            continue;

        // Each enum table is isolated: a failure reading/diffing one becomes a COMMENTED-OUT command for
        // that table only (Signum's per-step error handling), so the other enum tables still synchronize.
        try {
            // should: the expected rows, as full ENTITIES of the CLOSED EnumEntity<E> type (id + name; a
            // mixin's columns come from the entity's own defaults). insertSqlSync/updateSqlSync/copyRowFields
            // all cover mixins.
            const enumCtor = table.type as Type<EnumEntity>;
            const shouldByName = enumEntityMembers(enumObject).map(m => {
                const e = newInstance(enumCtor);
                e.id = m.id;
                e.name = m.name;
                return e;
            }).toMap(e => e.name);

            // current: the DB rows as ENTITIES, read with an ordinary LINQ query (Signum's
            // Administrator.TryRetrieveAll) — the in-memory Table is temporarily pointed at the names the
            // database still uses (a table renamed this run, and any renamed columns) for the duration of
            // the read, so no hand-written SELECT and no manual column mapping are needed. The entities are
            // the dictionary (Signum's `List<Entity> current`): each carries its persisted id and the clean
            // snapshot the Retriever took, which is what the merge below diffs against. A table not yet in
            // the DB (newly added enum) yields no current rows — its CREATE is earlier in this same script,
            // so every member becomes an INSERT that runs after it.
            const currentByName = (await Administrator.tryRetrieveAll(enumCtor, replacements)).toMap(row => row.name);

            for (const simplify of simplifyDiffEnums)
                simplify(table, shouldByName, currentByName);

            // Ask which removed member each new member renames (by name), then re-key current by the new name.
            const key = Replacements.keyEnumsForTable(table.name.name);
            await replacements.askForReplacements(new Set(currentByName.keys()), new Set(shouldByName.keys()), key);
            const current = replacements.applyReplacementsToOld(currentByName, key);

            // Signum's TEMP-ID pass. A member whose id CHANGED cannot simply be re-inserted at its new
            // id while another row still holds it, so those members are first moved aside to a free id
            // (Signum's `Clone`: the current row's id + 1_000_000), then the ordinary diff runs over
            // everything else, then they come back from the aside id to the real one. Three passes
            // where a swap of two members' ids needs all three.
            const usedIds = new Set<PrimaryKey>([...current.values()].map(e => e.id));
            const middle = new Map<string, EnumEntity>();
            for (const [name, cur] of current) {
                const should = shouldByName.get(name);
                if (should != null && should.id !== cur.id && usedIds.has(should.id)) {
                    const aside = newInstance(enumCtor);
                    aside.id = (Number(cur.id) + 1000000) as PrimaryKey;
                    aside.name = cur.name;
                    middle.set(name, aside);
                }
            }

            const only = (m: Map<string, EnumEntity>, inMiddle: boolean) =>
                new Map([...m].filter(([n]) => middle.has(n) === inMiddle));

            if (middle.size > 0)
                commands.push(await syncEnums(schema, sqlBuilder, table, only(current, true), middle));

            commands.push(await syncEnums(schema, sqlBuilder, table, only(current, false), only(shouldByName, false)));

            if (middle.size > 0)
                commands.push(await syncEnums(schema, sqlBuilder, table, middle, only(shouldByName, true)));
        } catch (e) {
            commands.push(commentedError(`enum table ${table.name.toString()}`, e));
        }
    }

    return SqlPreCommand.combine(Spacing.Double, ...commands);
}

// One pass of the enum-row diff, in Signum's THREE PHASES (its `SyncEnums`): every DELETE, then every
// merge, then every INSERT.
//
// The order is the whole point and it is not cosmetic. A member removed at id N and another added at
// the same id — which is what dropping a member and adding one at the same ordinal looks like, and what
// declining a rename prompt produces — collides on the primary key unless the delete is already done.
// altea used to emit one flat loop over the union of the names, which put the creates FIRST (the union
// is built model-side first), i.e. exactly the wrong way round.
//
// Within the merge phase, a member that kept its id is an UPDATE and one that did not is
// INSERT + move every incoming reference + DELETE. The caller has already moved aside any member whose
// new id is still occupied, so that INSERT cannot collide either.
async function syncEnums(schema: Schema, sqlBuilder: SqlBuilder, table: Table,
    current: Map<string, EnumEntity>, should: Map<string, EnumEntity>): Promise<SqlPreCommand | undefined> {

    const deletes: (SqlPreCommand | undefined)[] = [];
    const updates: (SqlPreCommand | undefined)[] = [];
    // A move (same name, new id) is INSERT new row → move every reference → DELETE old row. The three
    // phases are batched across members — one multi-row INSERT for all the new rows, then the
    // reference moves, then the deletes — which keeps each member's insert-before-delete order.
    const moveInserts: EnumEntity[] = [];
    const moveReferencesCmds: (SqlPreCommand | undefined)[] = [];
    const moveDeletes: (SqlPreCommand | undefined)[] = [];
    const creates: EnumEntity[] = [];

    for (const [name, cur] of current)
        if (!should.has(name))
            deletes.push(await deleteSqlSync(table, cur));

    for (const [name, s] of should) {
        const cur = current.get(name);
        if (cur == null) {
            creates.push(s);
        } else if (s.id === cur.id) {
            // Copy the expected values onto the RETRIEVED row and let its own change tracking decide —
            // updateSqlSync returns undefined for a row that did not drift. (Signum updates the
            // retrieved row directly, which works there because an EnumEntity's ToStr is derived from
            // its id; altea's name is a plain column, so the copy is what makes an accepted rename
            // actually script.)
            copyRowFields(cur, s);
            updates.push(updateSqlSync(table, cur));
        } else {
            moveInserts.push(s);
            moveReferencesCmds.push(moveReferences(schema, sqlBuilder, table, cur.id, s.id));
            moveDeletes.push(await deleteSqlSync(table, cur));
        }
    }

    return SqlPreCommand.combine(Spacing.Double, ...deletes, ...updates,
        insertManySqlSync(table, moveInserts), ...moveReferencesCmds, ...moveDeletes,
        insertManySqlSync(table, creates));
}

// UPDATE every incoming reference to an enum row from oldId to newId (Signum's re-index move).
function moveReferences(schema: Schema, sqlBuilder: SqlBuilder, enumTable: Table, oldId: PrimaryKey, newId: PrimaryKey): SqlPreCommand | undefined {
    const cmds: SqlPreCommand[] = [];
    for (const t of schema.tables.values())
        for (const col of Object.values(t.columns))
            if (col.referenceTable === enumTable)
                cmds.push(new SqlPreCommandSimple(`UPDATE ${sqlBuilder.objectName(t.name)} SET ${sqlBuilder.sqlEscape(col.name)} = ${newId} WHERE ${sqlBuilder.sqlEscape(col.name)} = ${oldId};`));
    return SqlPreCommand.combine(Spacing.Simple, ...cmds);
}
