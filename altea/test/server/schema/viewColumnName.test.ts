import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { reflect } from "@altea/altea/data/reflection"; // anchor for the transformer's @field injection
import { View } from "@altea/altea/data/entity";
import { column, tableName, viewPrimaryKey } from "@altea/altea/data/decorators";
import { ViewBuilder } from "@altea/altea/server/schema/viewBuilder";

// A view field's column is the field name verbatim — unless it declares `@column({ columnName })`, Signum's
// `[ColumnName("Name 2")]` on an IView field, for a foreign view whose columns are not identifiers.

@reflect
@tableName("nav1052.V_Sample")
class ColumnNameSampleView extends View {
    @viewPrimaryKey
    NR_: string | null;

    @column({ columnName: "Name 2" })
    name2: string | null;

    @column({ columnName: "Verkäufercode" })
    verkaufercode: string | null;
}

describe("ViewBuilder column names", () => {
    test("a declared columnName wins; otherwise the field name verbatim", () => {
        const table = new ViewBuilder().newView(ColumnNameSampleView);
        const names = Object.values(table.columns).map(c => c.name).sort();
        assert.deepEqual(names, ["NR_", "Name 2", "Verkäufercode"].sort());
    });
});
