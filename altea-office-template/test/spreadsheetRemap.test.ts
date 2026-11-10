import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { zipSync } from "fflate";
import { OxmlPackage, RelationshipTypes } from "@altea/altea-office-template/server/oxml/OxmlPackage";
import type { OxmlElement } from "@altea/altea-office-template/server/oxml/OxmlElement";
import { rewriteRefs } from "@altea/altea-office-template/server/spreadsheet/FormulaRewriter";
import { SpreadsheetBlockPlan } from "@altea/altea-office-template/server/spreadsheet/SpreadsheetBlockPlan";
import { finalize } from "@altea/altea-office-template/server/spreadsheet/SpreadsheetUtils";

// A sheet as the renderer leaves it: template row 4 is `@foreach`, row 5 the body, row 6 `@endforeach`,
// row 7 a total. The body was cloned `bodyCopies` times (all clones still carry r="5").

const SHEET_MAIN = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
const WORKSHEET = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml";
const S = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const X14 = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main";
const XM = "http://schemas.microsoft.com/office/excel/2006/main";

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

function xlsx(bodyCopies: number, tail: string): Uint8Array {
    const body = Array.from({ length: bodyCopies }, () => `<row r="5"><c r="B5"><v>1</v></c></row>`).join("");
    return zipSync({
        "[Content_Types].xml": utf8(
            `<?xml version="1.0" encoding="UTF-8"?>`
            + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
            + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`
            + `<Override PartName="/xl/workbook.xml" ContentType="${SHEET_MAIN}"/>`
            + `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${WORKSHEET}"/>`
            + `</Types>`),
        "_rels/.rels": utf8(
            `<?xml version="1.0" encoding="UTF-8"?>`
            + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
            + `<Relationship Id="rId1" Type="${RelationshipTypes.officeDocument}" Target="xl/workbook.xml"/>`
            + `</Relationships>`),
        "xl/workbook.xml": utf8(
            `<?xml version="1.0" encoding="UTF-8"?>`
            + `<workbook xmlns="${S}"><sheets/></workbook>`),
        "xl/_rels/workbook.xml.rels": utf8(
            `<?xml version="1.0" encoding="UTF-8"?>`
            + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
            + `<Relationship Id="rId1" Type="${RelationshipTypes.worksheet}" Target="worksheets/sheet1.xml"/>`
            + `</Relationships>`),
        "xl/worksheets/sheet1.xml": utf8(
            `<?xml version="1.0" encoding="UTF-8"?>`
            + `<worksheet xmlns="${S}" xmlns:x14="${X14}" xmlns:xm="${XM}">`
            + `<sheetData><row r="1"><c r="A1"><v>1</v></c></row>${body}<row r="7"><c r="B7"><v>1</v></c></row></sheetData>`
            + tail
            + `</worksheet>`),
    });
}

function finalizeSheet(bodyCopies: number, tail: string): OxmlElement {
    const package_ = OxmlPackage.load(xlsx(bodyCopies, tail));
    const root = package_.mainPart.partsOfType(RelationshipTypes.worksheet)[0].document.root;
    finalize(package_, [{ worksheet: root, firstRow: 4, lastRow: 6 }]);
    return root;
}

function attrs(root: OxmlElement, name: string, attr: string): (string | undefined)[] {
    return root.descendantsNamed(name).map(e => e.getAttribute(attr));
}

function texts(root: OxmlElement, name: string): string[] {
    return root.descendantsNamed(name).map(e => e.innerText);
}

describe("rewriteRefs", () => {
    test("leaves sheet-qualified references alone", () => {
        const shifted = (f: string) => rewriteRefs(f, r => ({ ...r, row: r.row + 10 }));
        assert.equal(shifted("Other!$A$1:$A$9"), "Other!$A$1:$A$9");
        assert.equal(shifted("'My Sheet'!A1+B2"), "'My Sheet'!A1+B12");
        assert.equal(shifted("SUM(Other!A1:A3,B1:B3)"), "SUM(Other!A1:A3,B11:B13)");
    });
});

describe("SpreadsheetBlockPlan.mapRowEnd", () => {
    test("an interior body row maps to the LAST data row", () => {
        const package_ = OxmlPackage.load(xlsx(4, ""));
        const root = package_.mainPart.partsOfType(RelationshipTypes.worksheet)[0].document.root;
        const plan = SpreadsheetBlockPlan.compute([...root.element("sheetData")!.elements("row")],
            [{ worksheet: root, firstRow: 4, lastRow: 6 }]);

        assert.equal(plan.mapRow(5), 4);
        assert.equal(plan.mapRowEnd(5), 7);
        assert.equal(plan.mapRowEnd(7), 8);
    });
});

describe("finalize remaps validations and conditional formatting", () => {
    test("classic data validations", () => {
        const root = finalizeSheet(4,
            `<dataValidations count="4">`
            + `<dataValidation type="list" sqref="B5"><formula1>Lists!$A$1:$A$9</formula1></dataValidation>`
            + `<dataValidation type="custom" sqref="C5"><formula1>C5&gt;0</formula1></dataValidation>`
            + `<dataValidation type="custom" sqref="D4"><formula1>TRUE</formula1></dataValidation>`
            + `<dataValidation type="whole" sqref="E7 A1"><formula1>$B$7</formula1></dataValidation>`
            + `</dataValidations>`);

        assert.deepEqual(attrs(root, "dataValidation", "sqref"), ["B4:B7", "C4:C7", "E8 A1"]);
        assert.deepEqual(texts(root, "formula1"), ["Lists!$A$1:$A$9", "C4>0", "$B$8"]);
        assert.equal(root.element("dataValidations")!.getAttribute("count"), "3");
    });

    test("x14 data validations in the extLst", () => {
        const root = finalizeSheet(4,
            `<extLst><ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}">`
            + `<x14:dataValidations count="1"><x14:dataValidation type="list">`
            + `<x14:formula1><xm:f>Lists!$B$1:$B$3</xm:f></x14:formula1><xm:sqref>F5</xm:sqref>`
            + `</x14:dataValidation></x14:dataValidations></ext></extLst>`);

        assert.deepEqual(texts(root, "xm:sqref"), ["F4:F7"]);
        assert.deepEqual(texts(root, "xm:f"), ["Lists!$B$1:$B$3"]);
    });

    test("conditional formatting", () => {
        const root = finalizeSheet(4,
            `<conditionalFormatting sqref="A5:C5"><cfRule type="expression" priority="1"><formula>$C5&gt;$C$7</formula></cfRule></conditionalFormatting>`
            + `<conditionalFormatting sqref="A6"><cfRule type="expression" priority="2"><formula>TRUE</formula></cfRule></conditionalFormatting>`);

        assert.deepEqual(attrs(root, "conditionalFormatting", "sqref"), ["A4:C7"]);
        assert.deepEqual(texts(root, "formula"), ["$C4>$C$8"]);
    });

    test("an empty block drops the body-row validations, and the emptied extLst", () => {
        const root = finalizeSheet(0,
            `<dataValidations count="1"><dataValidation type="list" sqref="B5"><formula1>$A$1</formula1></dataValidation></dataValidations>`
            + `<extLst><ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}">`
            + `<x14:dataValidations count="1"><x14:dataValidation type="list">`
            + `<x14:formula1><xm:f>Lists!$B$1:$B$3</xm:f></x14:formula1><xm:sqref>F5</xm:sqref>`
            + `</x14:dataValidation></x14:dataValidations></ext></extLst>`);

        assert.equal(root.element("dataValidations"), undefined);
        assert.equal(root.element("extLst"), undefined);
    });
});
