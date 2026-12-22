import "../../../data/globals"; // Array.prototype.toMap
import { Connector } from "../../connection/connector";
import { DiffTable, DiffColumn, DiffForeignKey, DiffForeignKeyColumn, DiffIndex, DiffIndexColumn } from "../diffModels";
import { view } from "../../table";
import {
    SysSchemas, SysTables, SysTypes, SysDefaultConstraints, SysFullTextIndexes,
} from "./sysTables";
import { FULL_TEXT_INDEX_NAME } from "../../schema/tableIndex";

// Port of Signum's Engine/Sync/SqlServer/SysTablesSchema.GetDatabaseDescription, scoped to
// the lean synchronizer (tables / columns / foreign keys). Faithful to Signum's single
// `from s in SysSchemas from t in s.Tables() select new DiffTable { … }` — the DiffTable,
// its DiffColumns (LEFT JOIN sys.types twice + sys.default_constraints) and its
// DiffForeignKeys (with a nested column sub-projection resolving names via correlated
// singles) are all built IN THE QUERY via `create`. Running it exercises the LINQ provider's
// SelectMany + nested projections + joins + correlated subqueries + typed-object construction.
//
// Divergences: async terminals; the byte→char length halving (fixSqlColumnLengthSqlServer)
// and default-schema 'dbo'→'' normalisation happen client-side (the latter inside create);
// temporal/index/stats/check/computed reads omitted.

export async function getDatabaseDescription(): Promise<Map<string, DiffTable>> {
    const dbCollation = await getDatabaseCollation();

    const tables = await view(SysSchemas)
        .flatMap(q(s => s.tables().map(q(t => ({ s, t })))))
        .map(q(st => DiffTable.create({
            schemaName: st.s.name,
            tableName: st.t.name,

            // System-versioning state (Signum's TemporalType / Period / TemporalTableName). The
            // period column names come from sys.periods joined back to sys.columns by column_id;
            // scalar firstOrNull yields null (not a sentinel) when the table has no period.
            temporalType: st.t.temporal_type,
            periodStartColumn: st.t.periods().map(q(p => st.t.columns().single(q(c => c.column_id == p.start_column_id)).$v.name)).firstOrNull().$v,
            periodEndColumn: st.t.periods().map(q(p => st.t.columns().single(q(c => c.column_id == p.end_column_id)).$v.name)).firstOrNull().$v,
            // The history table + its schema, navigated off the same nullable temporalTable() — the
            // two navs unify to one sys.tables OUTER APPLY, and SysTables.schema() is singleOrNull so
            // its OUTER APPLY preserves non-versioned tables (a null temporalTable → null schema).
            temporalTableName: st.t.temporalTable().$v!.name,
            temporalTableSchema: st.t.temporalTable().$v!.schema().$v!.name,

            primaryKeyName: st.t.keyConstraints().filter(q(k => k.type == "PK")).map(q(k => k.name)).firstOrNull().$v,

            columns: st.t.columns()
                .leftJoin(view(SysTypes), q(c => c.user_type_id), q(ut => ut.user_type_id), q((c, ut) => ({ c, ut })))
                .leftJoin(view(SysTypes), q(x => x.c.system_type_id), q(sty => sty.user_type_id), q((x, sty) => ({ c: x.c, ut: x.ut, sty })))
                .leftJoin(view(SysDefaultConstraints), q(x => x.c.default_object_id), q(dc => dc.object_id), q((x, dc) => ({ c: x.c, ut: x.ut, sty: x.sty, dc })))
                .map(q(x => DiffColumn.create({
                    name: x.c.name,
                    // Signum's ToSqlDbType: userType.name ?? sysType.name, numeric folds to decimal.
                    typeName: x.sty == null ? "udt" : (x.ut != null ? (x.ut.name == "numeric" ? "decimal" : x.ut.name) : x.sty.name),
                    nullable: x.c.is_nullable,
                    length: x.c.max_length,
                    precision: x.c.precision,
                    scale: x.c.scale,
                    identity: x.c.is_identity,
                    // A DB-default collation (or none) normalises to undefined in create.
                    collation: x.c.collation_name != dbCollation ? x.c.collation_name : null,
                    defaultName: x.dc == null ? null : x.dc.name,
                    defaultDefinition: x.dc == null ? null : x.dc.definition,
                })))
                .toArray().$v,

            multiForeignKeys: st.t.foreignKeys()
                .innerJoin(view(SysTables), q(fk => fk.referenced_object_id), q(rt => rt.object_id), q((fk, rt) => ({ fk, rt })))
                .map(q(fr => DiffForeignKey.create({
                    schemaName: fr.fk.schema().$v.name,
                    conname: fr.fk.name,
                    isDisabled: fr.fk.is_disabled,
                    isNotTrusted: fr.fk.is_not_trusted,
                    targetSchema: fr.rt.schema().$v!.name,
                    targetName: fr.rt.name,
                    columns: fr.fk.foreignKeyColumns()
                        .map(q(fkc => DiffForeignKeyColumn.create({
                            parent: st.t.columns().single(q(c => c.column_id == fkc.parent_column_id)).$v.name,
                            referenced: fr.rt.columns().single(q(c => c.column_id == fkc.referenced_column_id)).$v.name,
                        })))
                        .toArray().$v,
                })))
                .toArray().$v,

            // The table's indexes: each index with its (key + included) columns resolved to
            // names by joining sys.index_columns back to sys.columns on column_id (Signum's
            // SimpleIndices). is_primary_key rows are read too (the synchronizer filters them);
            // the heap row (index_id 0, NULL name — Signum's DiffIndexType.Heap) is skipped.
            indices: st.t.indices()
                .filter(q(i => i.name != null))
                .map(q(i => DiffIndex.create({
                    indexName: i.name,
                    isUnique: i.is_unique,
                    isPrimary: i.is_primary_key,
                    filterDefinition: i.filter_definition,
                    columns: i.indexColumns()
                        .innerJoin(st.t.columns(), q(ic => ic.column_id), q(c => c.column_id), q((ic, c) => ({ ic, c })))
                        .map(q(x => DiffIndexColumn.create({
                            index: x.ic.index_column_id,
                            columnName: x.c.name,
                            isDescending: x.ic.is_descending_key,
                            included: x.ic.is_included_column,
                        })))
                        .toArray().$v,
                })))
                .toArray().$v,
        })))
        .toArray();

    // SQL Server reports NChar/NVarChar length in bytes — halve to characters (Signum's
    // FixSqlColumnLengthSqlServer). Client-side (dialect-specific).
    for (const t of tables)
        t.fixSqlColumnLengthSqlServer();

    // Full-text indexes are not in sys.indexes — read them from sys.fulltext_indexes and attach a
    // synthetic DiffIndex (fixed name FULL_TEXT_INDEX) to the owning table, carrying its catalog
    // and covered columns (Signum's full-text section of SysTablesSchema). The model's
    // FullTextTableIndex maps to the same FULL_TEXT_INDEX name, so the diff aligns them.
    const fullTextIndexes = await view(SysFullTextIndexes)
        .map(q(fti => ({
            schemaName: fti.table().$v.schema().$v!.name,
            tableName: fti.table().$v.name,
            catalogName: fti.catalog().$v.name,
            columns: fti.indexColumns()
                .map(q(ic => fti.table().$v.columns().single(q(c => c.column_id == ic.column_id)).$v.name))
                .toArray().$v,
        })))
        .toArray();

    for (const ft of fullTextIndexes) {
        const schemaName = ft.schemaName === "dbo" ? "" : ft.schemaName;
        const dt = tables.find(t => t.name.name === ft.tableName && t.name.schema.name === schemaName);
        if (dt == null)
            continue;
        dt.indices[FULL_TEXT_INDEX_NAME] = DiffIndex.create({
            indexName: FULL_TEXT_INDEX_NAME,
            isFullText: true,
            fullTextCatalogName: ft.catalogName,
            columns: ft.columns.map(name => DiffIndexColumn.create({ index: 0, columnName: name })),
        });
    }

    return tables.toMap(t => t.name.toString());
}

async function getDatabaseCollation(): Promise<string> {
    const rows = await Connector.current().executeQuery("SELECT CAST(DATABASEPROPERTYEX(DB_NAME(),'Collation') AS nvarchar(200)) AS c");
    return (rows[0] as { c: string }).c;
}
