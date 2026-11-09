import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { parseSignumTranslations } from "@altea/altea/server/translations";

// Signum's translation files carry line breaks as numeric references (`&#xA;`), as .NET's XmlWriter writes them.
// fast-xml-parser decodes only NAMED references, so they used to reach the UI as the literal text "&#xA;".

describe("Signum translation files: entities", () => {
    test("numeric and named references are decoded once", () => {
        const xml = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<Translations>
  <Type Name="ProjectRequestMessage">
    <Member Name="HelpText" Description="Beispiele:&#xA;- Eine Quote von X%&#xA;- A &amp; B" />
    <Member Name="Literal" Description="Kein Umbruch: &amp;#xA;" />
  </Type>
</Translations>`;
        const types = parseSignumTranslations(xml);
        const fields = types["ProjectRequestMessage"]!.fields as Record<string, { niceName?: string }>;
        assert.equal(fields["HelpText"]!.niceName, "Beispiele:\n- Eine Quote von X%\n- A & B");
        assert.equal(fields["Literal"]!.niceName, "Kein Umbruch: &#xA;");
    });
});
