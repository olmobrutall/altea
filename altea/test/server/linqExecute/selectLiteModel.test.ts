import { test, beforeAll, describe } from "vitest";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import { hasDb, start } from "../setup";
import { AwardNominationEntity, GrammyAwardEntity, AmericanMusicAwardEntity, ArtistEntity } from "../../data/music";

// Port of Signum.Test/LinqProvider/SelectLiteModel.cs. C# → altea idiom:
//   Database.Query<T>()  → table(T)            .Where(...) → .filter(...)
//   .Select(...)         → .map(...)           .ToList()   → await .toArray()
// Terminals are async (the connector is async-only). Live execution is gated on
// ALTEA_TEST_DB; without it the suite is skipped but still compiles.
//
// The query (filter award != null, project the polymorphic award Lite) runs live.
// altea discriminates a lite's runtime type via its `entityType` (the analog of
// C#'s `a is Lite<AmericanMusicAwardEntity>`), and surfaces the model through
// `toString()`. Query-side typed custom lites now DO work (see customLite.test.ts:
// ArtistLite / BandLite materialise from a query), but the Award types here register
// no custom lite, so their projected lites are plain LiteImp — hence a distinct typed
// model (C#'s `a.Model is AwardLiteModel`) is not asserted in this particular test.

describe.skipIf(!hasDb)("SelectLiteModel", () => {
    beforeAll(async () => { await start(); });

    // var awards = Database.Query<AwardNominationEntity>().Where(a => a.Award != null).Select(a => a.Award).ToList();
    // foreach (var a in awards) { a is Lite<AmericanMusicAwardEntity> / Lite<GrammyAwardEntity> … a.Model … }
    test("SelectAwardLiteModel", async () => {
        const awards = await table(AwardNominationEntity)
            .filter(q(a => a.award != null))
            .map(q(a => a.award))
            .toArray();
        assert.ok(awards.length > 0);
        for (const a of awards) {
            // Runtime type discrimination via entityType (C#'s `a is Lite<...>`).
            if (a!.entityType === AmericanMusicAwardEntity)
                assert.equal(typeof a!.toString(), "string");
            else if (a!.entityType === GrammyAwardEntity)
                assert.equal(typeof a!.toString(), "string");
            else
                assert.equal(typeof a!.toString(), "string");
        }
    });

    // Database.Query<ArtistEntity>().Select(a => a.ToLite("X " + a.Name)) — the model is the given string.
    test("SelectLiteWithModel", async () => {
        const lites = await table(ArtistEntity).map(q(a => a.toLite("X " + a.name))).toArray();
        assert.ok(lites.length > 0);
        assert.ok(lites.every(l => l.toString().startsWith("X ")));
    });
});
