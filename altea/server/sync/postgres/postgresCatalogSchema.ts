import "../../../data/globals"; // Array.prototype.toMap
import { DiffSchema, DiffTable, DiffColumn, DiffForeignKey, DiffForeignKeyColumn, DiffIndex, DiffIndexColumn } from "../diffModels";
import { view } from "../../table";
import { PgNamespace } from "./postgresCatalog";
import { generateSubscripts, PostgresFunctions } from "./postgresFunctions";

// Port of Signum's Engine/Sync/Postgres/PostgresCatalogSchema.GetDatabaseDescription, now
// faithful to Signum's single giant query: `from ns in PgNamespace where !ns.IsInternal()
// from t in ns.Tables() select new DiffTable { … }`. The whole DiffTable graph — DiffColumns
// (type via the pg_type nav, length via _pg_char_max_length, precision/scale from atttypmod,
// default via pg_get_expr over the pg_attrdef nav), DiffForeignKeys and DiffIndexes (their
// column lists built with generate_subscripts + array subscripting, exactly like Signum) — is
// constructed IN THE QUERY via `.create`. This exercises SelectMany, nested projections,
// correlated subqueries, CROSS JOIN LATERAL set-returning functions and typed-object
// construction. Divergences vs Signum: async terminals; 'public'→'' (in create); precision/
// scale computed with integer `/` and `%` (Postgres integer division) instead of `>> 16` /
// `& 65535` (altea's formatter has no bitwise operators — the results are identical);
// temporal/computed/stats/vector reads omitted.

// pg_type oid of `numeric` — precision/scale are packed into atttypmod only for this type.
const NUMERIC_OID = 1700;

export async function getDatabaseDescription(): Promise<Map<string, DiffTable>> {
    const tables = await view(PgNamespace)
        .filter(q(ns => !ns.isInternal()))
        .flatMap(q(ns => ns.tables().map(q(t => ({ ns, t })))))
        .map(q(x => DiffTable.create({
            schemaName: x.ns.nspname,
            tableName: x.t.relname,
            owner: x.t.owner().$v!.rolname,

            // The system-versioning trigger, if any (Signum's DiffTable.VersionningTrigger): the
            // trigger on this table whose function is the generic `versioning`. Its presence marks
            // the table as system-versioned in the database.
            // The `tgname == null ? null` guard mirrors Signum: a correlated firstOrNull over an
            // empty set projects a NULL-filled sentinel row rather than a null object, so map the
            // sentinel (null tgname) back to null. tgargs (the raw bytea) is decoded below.
            versioningTrigger: x.t.triggers()
                .filter(q(tr => tr.proc().$v.proname == "versioning"))
                .map(q(tr => tr.tgname == null ? null : ({ tgname: tr.tgname, tgargsRaw: tr.tgargs })))
                .firstOrNull().$v,

            primaryKeyName: x.t.constraints()
                .filter(q(c => c.contype == "p"))
                .map(q(c => c.conname))
                .firstOrNull().$v,

            columns: x.t.attributes()
                .filter(q(a => !a.attisdropped && a.attnum > 0))
                .map(q(a => DiffColumn.create({
                    name: a.attname,
                    typeName: a.type().$v.typname,
                    nullable: !a.attnotnull,
                    // char/varchar declared length (NULL → -1 in create); numeric packs
                    // precision/scale into atttypmod - 4 (high/low 16 bits).
                    length: PostgresFunctions._pg_char_max_length(a.atttypid, a.atttypmod),
                    precision: a.atttypid == NUMERIC_OID && a.atttypmod > 0 ? (a.atttypmod - 4) / 65536 : 0,
                    scale: a.atttypid == NUMERIC_OID && a.atttypmod > 0 ? (a.atttypmod - 4) % 65536 : 0,
                    identity: a.attidentity == "a", // GENERATED ALWAYS AS IDENTITY
                    // pg_get_expr decompiles the stored default; NULL (no default) → NULL.
                    // adrelid == attrelid, so we pass attrelid directly and read adbin via the nav.
                    // A STORED generated column (attgenerated == 's', e.g. the full-text tsvector
                    // column) also keeps its expression in pg_attrdef, but it is a GENERATED ALWAYS
                    // clause, not a DEFAULT — reading it as a default would make the synchronizer
                    // churn (drop/re-add a phantom default), so skip it for generated columns.
                    defaultDefinition: a.attgenerated == "s" ? null : PostgresFunctions.pg_get_expr(a.attrDef().$v!.adbin, a.attrelid),
                })))
                .toArray().$v,

            multiForeignKeys: x.t.constraints()
                .filter(q(c => c.contype == "f"))
                .map(q(fk => DiffForeignKey.create({
                    schemaName: x.ns.nspname,
                    conname: fk.conname,
                    targetSchema: fk.targetTable().$v.namespace().$v.nspname,
                    targetName: fk.targetTable().$v.relname,
                    // generate_subscripts(conkey, 1) iterates the FK's columns (Signum); conkey[i]
                    // / confkey[i] give the parent/referenced attnums, resolved to names via the
                    // attribute tables.
                    columns: generateSubscripts(fk.conkey, 1).map(q(i => DiffForeignKeyColumn.create({
                        parent: x.t.attributes().single(q(c => c.attnum == fk.conkey[i])).$v.attname,
                        referenced: fk.targetTable().$v.attributes().single(q(c => c.attnum == fk.confkey[i])).$v.attname,
                    }))).toArray().$v,
                })))
                .toArray().$v,

            indices: x.t.indices()
                .map(q(ix => DiffIndex.create({
                    indexName: ix.class().$v.relname,
                    isUnique: ix.indisunique,
                    isPrimary: ix.indisprimary,
                    filterDefinition: PostgresFunctions.pg_get_expr(ix.indpred, ix.indrelid),
                    // indkey is a 0-based int2vector; generate_subscripts yields 0..n-1, and a
                    // subscript >= indnkeyatts is an INCLUDE column (Signum).
                    columns: generateSubscripts(ix.indkey, 1).map(q(i => DiffIndexColumn.create({
                        index: i,
                        columnName: x.t.attributes().single(q(a => a.attnum == ix.indkey[i])).$v.attname,
                        included: i >= ix.indnkeyatts,
                    }))).toArray().$v,
                })))
                .toArray().$v,
        })))
        .toArray();

    // Decode each versioning trigger's tgargs (Signum's ParseVersionFunctionParam, done client-
    // side): pg_trigger.tgargs is a bytea holding each string literal followed by a NUL, so split
    // on NUL and drop the trailing empty. Leaves `args` = [sys_period, historyTable, columnList],
    // matching SqlBuilder.versioningTriggerArgs, so the synchronizer can compare them.
    for (const t of tables)
        if (t.versioningTrigger != null)
            t.versioningTrigger.args = decodeTgargs(t.versioningTrigger.tgargsRaw);

    return tables.toMap(t => t.name.toString());
}

// Signum's PostgresCatalogSchema.GetSchemaNames.
export async function getSchemaNames(): Promise<Map<string, DiffSchema>> {
    const schemas = await view(PgNamespace)
        .filter(q(ns => !ns.isInternal()))
        .map(q(ns => ({ schemaName: ns.nspname, owner: ns.owner().$v!.rolname })))
        .toArray();

    return schemas.map(s => DiffSchema.create(s)).toMap(s => s.name.toString());
}

// pg_trigger.tgargs: NUL-separated, NUL-terminated string literals. node-pg returns bytea as a
// Buffer; a text driver might yield a `\x…` hex string — handle both, then split on NUL.
function decodeTgargs(raw: unknown): string[] {
    let text: string;
    if (raw == null)
        return [];
    else if (Buffer.isBuffer(raw))
        text = raw.toString("utf8");
    else if (raw instanceof Uint8Array)
        text = Buffer.from(raw).toString("utf8");
    else if (typeof raw === "string" && raw.startsWith("\\x"))
        text = Buffer.from(raw.slice(2), "hex").toString("utf8");
    else
        text = String(raw);

    const parts = text.split("\0");
    if (parts.length > 0 && parts[parts.length - 1] === "")
        parts.pop();
    return parts;
}
