import { describe, test, beforeAll } from "vitest";
import assert from "node:assert/strict";
import { table } from "@altea/altea/server/table";
import { DQueryable } from "@altea/altea/server/dynamicQuery/dQueryable";
import { FilterCondition, FilterOperationKeys } from "@altea/altea/server/dynamicQuery/requests";
import { SubTokensOptionsAll, type QueryToken } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import { RootToken } from "@altea/altea/data/dynamicQuery/tokens/rootToken";
import { CultureInfo } from "@altea/altea/data/utils/cultureInfo";
import "@altea/altea/server/dynamicQuery/tokenExpressions";
import { hasDb, start } from "./setup";
import { ColorEntity } from "../data/catalog";

// The `Translated` column against a real database: the current UI culture's text, else its neutral
// culture's, else the stored value.

function tok(path: string): QueryToken {
    let t: QueryToken = new RootToken(ColorEntity);
    for (const step of path.split("."))
        t = t.subToken(step, SubTokensOptionsAll)!;
    return t;
}

function translatedByCode(culture: string, filterValue?: string): Promise<Record<string, unknown>> {
    return CultureInfo.withUICulture(culture, async () => {
        const columns = [tok("Code"), tok("Name.Translated")];
        let dq = table(ColorEntity).toDQueryable() as DQueryable;
        if (filterValue != undefined)
            dq = dq.where([new FilterCondition(columns[1]!, FilterOperationKeys.EqualTo, filterValue)]);
        const rt = (await dq.select(columns).toDEnumerable()).toResultTable(columns);
        const result: Record<string, unknown> = {};
        rt.columns[0]!.values.forEach((code, i) => { result[code as string] = rt.columns[1]!.values[i]; });
        return result;
    });
}

describe.skipIf(!hasDb)("Translated column (live DB)", () => {
    beforeAll(async () => { await start(); });

    test("the exact culture's translation", async () => {
        assert.deepEqual(await translatedByCode("es-AR"), { R: "Colorado", G: "Verde", B: "Blue" });
    });

    test("the neutral culture's, when the exact one has none", async () => {
        assert.deepEqual(await translatedByCode("es"), { R: "Rojo", G: "Verde", B: "Blue" });
        assert.deepEqual(await translatedByCode("es-ES"), { R: "Rojo", G: "Verde", B: "Blue" });
    });

    test("the stored value, when the culture has no translation", async () => {
        assert.deepEqual(await translatedByCode("fr"), { R: "Red", G: "Green", B: "Blue" });
    });

    test("a filter on the column sees the translation, and the fallback", async () => {
        assert.deepEqual(await translatedByCode("es", "Rojo"), { R: "Rojo" });
        assert.deepEqual(await translatedByCode("es", "Blue"), { B: "Blue" });
    });
});
