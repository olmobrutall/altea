import { beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { hasDb, start } from "../setup";
import { CountryEntity, LabelEntity } from "../../data/music";

// Signum's Transaction.PreRealCommit (Engine/Connection/Transaction.cs): the handlers run just before the
// real COMMIT, inside the transaction — each ONCE, removed as it runs, the loop going on while handlers
// remain (one a handler adds runs too) — and a handler that throws rolls the whole transaction back.
// `Transaction.preRealCommitOnly` is Signum's `PreRealCommitOnly()`: the same, without committing, for a
// test inside a noCommit scope. The authorization Write check is the main client.

describe.skipIf(!hasDb)("Transaction.preRealCommit", () => {
    beforeAll(async () => { await start(); });

    test("a handler that throws rolls the transaction back, after every write of it", async () => {
        const name = "PreRealCommit refused";
        let countAtPreCommit: number | undefined;
        await assert.rejects(Transaction.create(async () => {
            const country = await table(CountryEntity).first();
            await LabelEntity.create({ name, country, owner: null }).save();
            Transaction.preRealCommit(async () => {
                countAtPreCommit = await table(LabelEntity).count(q(l => l.name == name));
                throw new Error("refused at pre-commit");
            });
        }), /refused at pre-commit/);
        assert.equal(countAtPreCommit, 1, "the handler sees the transaction's own writes");
        assert.equal(await table(LabelEntity).count(q(l => l.name == name)), 0, "rolled back");
    });

    test("a nested transaction's handler runs at the OUTER commit", async () => {
        const order: string[] = [];
        await Transaction.create(async () => {
            await table(CountryEntity).count();
            await Transaction.create(async () => {
                Transaction.preRealCommit(() => { order.push("inner pre"); });
            });
            order.push("inner done");
        });
        assert.deepEqual(order, ["inner done", "inner pre"]);
    });

    test("each handler runs once, and one added by a handler runs too", async () => {
        const order: string[] = [];
        await Transaction.noCommit(async () => {
            await table(CountryEntity).count();
            Transaction.preRealCommit(() => {
                order.push("first");
                Transaction.preRealCommit(() => { order.push("added"); });
            });
            await Transaction.preRealCommitOnly();
            await Transaction.preRealCommitOnly();
        });
        assert.deepEqual(order, ["first", "added"]);
    });

    test("preRealCommitOnly needs a real transaction", async () => {
        await assert.rejects(Transaction.preRealCommitOnly(), /No Transaction created yet/);
        await Transaction.create(async () => {
            await table(CountryEntity).count();
            await assert.rejects(Transaction.namedSavePoint("prc_sp", () => Transaction.preRealCommitOnly()), /only a real transaction/);
        });
    });
});
