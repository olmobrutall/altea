import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { Entity } from "@altea/altea/data/entity";
import { reflect } from "@altea/altea/data/reflection";
import { UserAssetsImporter, parseAssets } from "@altea/altea-user-assets/server/UserAssetsImportExport";
import {
    first, evalToXml, evalFromXml, hasScripts, type TwoLanguageScript,
} from "@altea/altea-user-assets/server/XmlUtils";

// A script stored in both languages (altea-eval's EvalEmbedded) goes out as Signum's element (the C#) plus
// a `TS` sibling, as real CDATA, and comes back without wiping a language the file does not carry.

@reflect
class TlsProbeEntity extends Entity {
    name: string;
}

const scriptsOf = new WeakMap<TlsProbeEntity, { eval: TwoLanguageScript; actors: TwoLanguageScript }>();

UserAssetsImporter.register<TlsProbeEntity>({
    elementName: "TlsProbe",
    create: () => new TlsProbeEntity(),
    load: async () => undefined,
    save: async () => { },
    toXml: e => {
        const s = scriptsOf.get(e)!;
        const evalXml: Record<string, unknown> = {};
        evalToXml(evalXml, "Script", s.eval);
        const o: Record<string, unknown> = { Eval: evalXml };
        evalToXml(o, "ActorsEval", s.actors);
        return o;
    },
    fromXml: () => { },
});

function probe(eval_: TwoLanguageScript, actors: TwoLanguageScript): TlsProbeEntity {
    const e = TlsProbeEntity.create({ name: "probe" });
    e.id = "3f2c1b9e-0000-4000-8000-000000000001" as never;
    scriptsOf.set(e, { eval: eval_, actors });
    return e;
}

const blank = (): TwoLanguageScript => ({ scriptTS: null, scriptCS: null });

describe("two-language scripts in user-asset XML", () => {

    test("both languages are written as CDATA, Signum's element holding the C#", async () => {
        const xml = await UserAssetsImporter.toXml([probe(
            { scriptCS: "return e.A < 3 && e.B;", scriptTS: "e.a < 3 && e.b" },
            { scriptCS: "return new[] { e.Owner };", scriptTS: null })]);

        assert.ok(!xml.includes("#cdata"), xml);
        assert.ok(xml.includes("<![CDATA[return e.A < 3 && e.B;]]>"), xml);
        assert.ok(xml.includes("<![CDATA[e.a < 3 && e.b]]>"), xml);
        assert.match(xml, /<Script>\s*<!\[CDATA\[return e\.A/);
        assert.match(xml, /<ScriptTS>\s*<!\[CDATA\[e\.a/);
        assert.ok(!xml.includes("ActorsEvalTS"), "an empty language is not written");
    });

    test("an exported file reads back into both languages", async () => {
        const xml = await UserAssetsImporter.toXml([probe(
            { scriptCS: "return e.A < 3 && e.B;", scriptTS: "e.a < 3 && e.b" }, blank())]);
        const obj = parseAssets(xml)[0].obj;

        const ev = evalFromXml(first(obj["Eval"])!, "Script", null, blank);
        assert.equal(ev.scriptCS, "return e.A < 3 && e.B;");
        assert.equal(ev.scriptTS, "e.a < 3 && e.b");
    });

    test("a Signum file (C# only) keeps the TypeScript already translated", () => {
        const signum = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<Entities>
  <TlsProbe Guid="3f2c1b9e-0000-4000-8000-000000000002">
    <Eval><Script><![CDATA[return e.State == State.Open;]]></Script></Eval>
    <ActorsEval><![CDATA[return new[] { e.Owner };]]></ActorsEval>
  </TlsProbe>
</Entities>`;
        const obj = parseAssets(signum)[0].obj;

        const existing: TwoLanguageScript = { scriptCS: "old C#", scriptTS: "e.state == \"Open\"" };
        const ev = evalFromXml(first(obj["Eval"])!, "Script", existing, blank);
        assert.equal(ev, existing, "the eval the entity has is reused");
        assert.equal(ev.scriptCS, "return e.State == State.Open;");
        assert.equal(ev.scriptTS, "e.state == \"Open\"");

        assert.ok(hasScripts(obj, "ActorsEval"));
        const actors = evalFromXml(obj, "ActorsEval", null, blank);
        assert.equal(actors.scriptCS, "return new[] { e.Owner };");
        assert.equal(actors.scriptTS, null);

        assert.ok(!hasScripts(obj, "SubEntitiesEval"));
    });
});
