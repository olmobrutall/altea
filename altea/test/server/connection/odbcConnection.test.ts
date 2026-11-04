import { test, describe, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { SqlServerConnector, isIntegratedSecurity, renameParameters, toOdbcConnectionString } from "@altea/altea/server/connection/sqlServerConnector";
import { Connector, type ConnectionHandle } from "@altea/altea/server/connection/connector";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { denormalizeTemporal } from "@altea/altea/server/normalizeScalar";

// Windows authentication goes through ODBC (`msnodesqlv8`), because tedious has no SSPI. The connection
// string stays the ADO.NET one a Signum application uses.

describe("ADO.NET → ODBC connection string", () => {
    test("Integrated Security in its spellings", () => {
        assert.equal(isIntegratedSecurity("Data Source=.;Integrated Security=true"), true);
        assert.equal(isIntegratedSecurity("Data Source=.;Integrated Security=SSPI"), true);
        assert.equal(isIntegratedSecurity("Server=.;Trusted_Connection=yes"), true);
        assert.equal(isIntegratedSecurity("Server=.;User Id=sa;Password=x"), false);
        assert.equal(isIntegratedSecurity("Server=.;Integrated Security=false"), false);
    });

    test("a Signum connection string", () => {
        assert.equal(
            toOdbcConnectionString("Data Source=.\\SQLEXPRESS;Initial Catalog=Northwind;Integrated Security=true;TrustServerCertificate=true"),
            "Driver={ODBC Driver 17 for SQL Server};Server=.\\SQLEXPRESS;Database=Northwind;Trusted_Connection=yes;TrustServerCertificate=yes");
    });

    test("a Driver key picks the ODBC driver, unknown keys are dropped", () => {
        assert.equal(
            toOdbcConnectionString("Server=db;Database=X;Integrated Security=SSPI;Driver={ODBC Driver 18 for SQL Server};MultipleActiveResultSets=true;Encrypt=false"),
            "Driver={ODBC Driver 18 for SQL Server};Server=db;Database=X;Trusted_Connection=yes;Encrypt=no");
    });
});

describe("ODBC parameter names", () => {
    // ODBC binds its placeholders as @P1, @P2…, and SQL Server variable names are case-insensitive.
    test("@pN is renamed, except inside a literal or a bracketed name", () => {
        assert.equal(
            renameParameters("SELECT [@p1], '@p1 it''s @p2', N'x' FROM T WHERE a = @p1 AND b = @p10 AND c = @param"),
            "SELECT [@p1], '@p1 it''s @p2', N'x' FROM T WHERE a = @_p1 AND b = @_p10 AND c = @param");
    });
});

// A live probe, read-only on the database itself (it writes only to a global temp table in tempdb, dropped
// afterwards — global because the pool may hand each statement a different session):
// ALTEA_ODBC_TEST_DB is an ADO.NET string with Integrated Security, e.g.
// `Data Source=.\SQLEXPRESS;Initial Catalog=master;Integrated Security=true;TrustServerCertificate=true`.
const connectionString = process.env["ALTEA_ODBC_TEST_DB"];

describe.skipIf(connectionString == undefined)("Windows authentication through ODBC", () => {
    let connector: SqlServerConnector;
    let handle: ConnectionHandle;
    const probe = `##odbcProbe_${process.pid}`;

    beforeAll(async () => {
        connector = new SqlServerConnector(new SchemaBuilder().schema, connectionString!);
        handle = await connector.openConnection();
        await handle.executeNonQuery(`CREATE TABLE ${probe} (id INT IDENTITY PRIMARY KEY, name NVARCHAR(100) NULL, `
            + "amount DECIMAL(18, 2) NULL, big BIGINT NULL, flag BIT NULL, g UNIQUEIDENTIFIER NULL, at DATETIME2 NULL)");
    });

    afterAll(async () => {
        await handle?.executeNonQuery(`DROP TABLE IF EXISTS ${probe}`);
        await handle?.dispose();
        await connector?.closeConnection();
    });

    test("connects as the Windows user, to the named database", async () => {
        const rows = await handle.executeQuery("SELECT DB_NAME() AS db, SYSTEM_USER AS login") as { db: string; login: string }[];
        assert.equal(rows[0]!.db.toLowerCase(), connector.databaseName().toLowerCase());
        assert.match(rows[0]!.login, /\\/);
    });

    test("parameters and values round-trip as with tedious", async () => {
        const guid = "6f9619ff-8b86-d011-b42d-00c04fc964ff";
        await handle.executeNonQuery(`INSERT INTO ${probe} (name, amount, big, flag, g, at) VALUES (@p0, @p1, @p2, @p3, @p4, @p5)`,
            ["Müller", "1234.56", "9007199254740993", true, guid, "2024-07-01T10:15:30.123"]);

        const row = (await handle.executeQuery(`SELECT name, amount, big, flag, g, at FROM ${probe} WHERE name = @p0`, ["Müller"]))[0] as
            { name: string; amount: unknown; big: unknown; flag: boolean; g: string; at: Date };
        assert.equal(row.name, "Müller");
        assert.equal(Number(row.amount), 1234.56);
        assert.equal(String(row.big), "9007199254740993");
        assert.equal(row.flag, true);
        assert.equal(row.g.toLowerCase(), guid);
        assert.equal(String(denormalizeTemporal(row.at, "dateTime")), "2024-07-01T10:15:30.123");
    });

    test("an IDENTITY id is a number, as with tedious", async () => {
        // ODBC reports the column as `int identity`, which mssql's adapter does not recognise; it used to come
        // back as the STRING "1", so every lookup keyed by the id missed.
        await handle.executeNonQuery(`INSERT INTO ${probe} (name) VALUES (@p0)`, ["identity"]);
        const row = (await handle.executeQuery(`SELECT id, big FROM ${probe} WHERE name = @p0`, ["identity"]))[0] as { id: unknown };
        assert.equal(typeof row.id, "number");
    });

    test("statements issued together on one transaction run one after the other", async () => {
        // A Promise.all over queries of one scope: mssql's Transaction refuses a second request while one is
        // in flight, so the handle queues them, as Postgres's client does.
        const tx = await connector.openConnection();
        await tx.beginTransaction();
        try {
            const results = await Promise.all([1, 2, 3, 4].map(i =>
                tx.executeQuery(`SELECT @p0 AS n`, [i]) as Promise<{ n: number }[]>));
            assert.deepEqual(results.map(r => Number(r[0]!.n)), [1, 2, 3, 4]);
        } finally {
            await tx.rollback();
            await tx.dispose();
        }
    });

    test("a new transaction's first statements, issued together, share ONE connection and BEGIN", async () => {
        // Each used to open its own connection and begin its own transaction, and one could be handed a
        // handle whose BEGIN had not finished ("Transaction has not begun").
        const sessions = await Connector.withConnector(connector, () => Transaction.create(() =>
            Promise.all([1, 2, 3].map(() => connector.executeQuery("SELECT @@SPID AS spid") as Promise<{ spid: number }[]>))));
        assert.equal(new Set(sessions.map(r => Number(r[0]!.spid))).size, 1);
    });

    test("a rolled-back transaction leaves nothing behind", async () => {
        // A handle belongs to ONE transaction (Transaction disposes it), so this one gets its own.
        const tx = await connector.openConnection();
        await tx.beginTransaction();
        await tx.executeNonQuery(`INSERT INTO ${probe} (name) VALUES (@p0)`, ["rolled back"]);
        await tx.rollback();
        await tx.dispose();
        const rows = await handle.executeQuery(`SELECT COUNT(*) AS n FROM ${probe} WHERE name = @p0`, ["rolled back"]) as { n: number }[];
        assert.equal(Number(rows[0]!.n), 0);
    });
});
