import { test, describe, beforeAll } from "vitest";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import { retrieve } from "@altea/altea/server/Database";
import { hasDb, start } from "../setup";
import { NoteWithDateEntity } from "../../data/note";

// A uuid primary key is a STRING on this side, and SQL Server writes a `uniqueidentifier` in upper case where
// PostgreSQL (and `crypto.randomUUID()`) writes lower case. The connector reads it in the canonical lower case, so
// an id read back equals the one it was saved / imported with, and `retrieve` finds it — it keyed the rows it read
// by id, so `retrieve(T, "02cb…")` of a row SQL Server answered as "02CB…" threw EntityNotFound (a re-imported
// workflow). Signum compares Guid values.
describe.skipIf(!hasDb)("uuid primary keys", () => {
    beforeAll(async () => { await start(); });

    test("an id is read in lower case, and retrieve finds it", async () => {
        const ids = await table(NoteWithDateEntity).map(q(n => n.id)).toArray();
        assert.ok(ids.length > 0, "the music data seeds notes");
        for (const id of ids)
            assert.equal(String(id), String(id).toLowerCase());

        const note = await retrieve(NoteWithDateEntity, ids[0]!);
        assert.equal(String(note.id), String(ids[0]));
    });
});
