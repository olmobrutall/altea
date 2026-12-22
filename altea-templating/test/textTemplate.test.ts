import { test, describe, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import { Entity } from "@altea/altea/data/entity";
import { reflect } from "@altea/altea/data/reflection";
import { backReference, format, part, valueField } from "@altea/altea/data/decorators";
import { setLegacyPropertyPaths } from "@altea/altea/data/propertyRoute";
import type { Lite } from "@altea/altea/data/lite";
import { TextTemplateParser } from "@altea/altea-templating/server/TextTemplateParser";
import { TextTemplateParameters } from "@altea/altea-templating/server/TextTemplateParser.Nodes";
import { TemplateSynchronizationContext } from "@altea/altea-templating/server/TemplateSync";
import { StringDistance } from "@altea/altea/server/sync/stringDistance";

// Port of Signum.Extensions.Test/TextTemplateTest.cs: text templates rendered over an in-memory model
// (m:), so no database or query is needed.

class GuestModel {
    name: string | null = null;
    age: number | null = null;
}

class MeetingModel {
    title: string | null = null;
    number: number | null = null;
    isPublic = false;
    owner: GuestModel | null = null;
    guests: GuestModel[] = [];
    owners: GuestModel[] = [];
}

function guest(name: string | null, age: number | null): GuestModel {
    return Object.assign(new GuestModel(), { name, age });
}

function kickoff(): MeetingModel {
    return Object.assign(new MeetingModel(), {
        title: "Kickoff",
        number: 3,
        isPublic: true,
        owner: guest("Ann", 50),
        guests: [guest("John", 30), guest("Mary", 45), guest(null, null)],
    });
}

function render(template: string, model: MeetingModel = kickoff()): string {
    const block = TextTemplateParser.parse(template, undefined, MeetingModel);
    const p = new TextTemplateParameters(null, "en", undefined);
    p.model = model;
    return block.print(p);
}

function errors(template: string): string {
    return TextTemplateParser.tryParse(template, undefined, MeetingModel).errorMessage;
}

describe("TextTemplateTest", () => {
    test("Value", () => {
        assert.equal(render("Meeting @[m:title] number @[m:number]"), "Meeting Kickoff number 3");
        assert.equal(render("Owner: @[m:owner.name]"), "Owner: Ann");
        assert.equal(render("Owner: @[m:owner.name]", new MeetingModel()), "Owner: ");
    });

    test("IfElse", () => {
        assert.equal(render("@if[m:isPublic]public@else private@endif"), "public");
        assert.equal(render("@if[m:isPublic]public@else private@endif", new MeetingModel()), " private");
    });

    test("IfAndOr", () => {
        assert.equal(render("@if[m:isPublic && m:title=Kickoff]yes@endif"), "yes");
        assert.equal(render("@if[m:title=Other AND m:title=Kickoff]yes@endif"), "");
        assert.equal(render("@if[m:title=Other || m:title=Kickoff]yes@endif"), "yes");
        assert.equal(render("@if[m:title=Other OR m:title=Another]yes@endif"), "");
    });

    for (const [title, expected] of [["Kickoff", "filled"], ["", "empty"], [null, "empty"]] as const)
        test(`IfStringComparedToNothing (${JSON.stringify(title)})`, () => {
            const model = Object.assign(kickoff(), { title });

            assert.equal(render("@if[m:title!=]filled@else empty@endif", model).trim(), expected);
            assert.equal(render("@if[m:title=]empty@else filled@endif", model).trim(), expected);
            assert.equal(render("@if[m:title]filled@else empty@endif", model).trim(), expected);
        });

    test("Foreach", () => {
        assert.equal(render("@foreach[m:guests] as $g@[$g.name](@[$g.age]) @endforeach"), "John(30) Mary(45) () ");
        assert.equal(render("Guests: @foreach[m:guests] as $g@[$g.name]@endforeach.", new MeetingModel()), "Guests: .");
    });

    test("Any", () => {
        assert.equal(render("@if[m:guests.Any($g => $g.age > 40)]yes@endif"), "yes");
        assert.equal(render("@if[m:guests.Any($g => $g.age > 60)]yes@endif"), "");
        assert.equal(render("@if[m:guests.Any($g => $g.age > 0)]yes@endif", new MeetingModel()), "");
    });

    test("All", () => {
        assert.equal(render("@if[m:guests.All($g => $g.name != )]yes@endif"), "");
        assert.equal(render("@if[m:guests.All($g => $g.age != 99)]yes@endif"), "yes");
        assert.equal(render("@if[m:guests.All($g => $g.age > 100)]yes@endif", new MeetingModel()), "yes");
    });

    test("QuantifierCombined", () => {
        // Inside the lambda the separators belong to the lambda; outside they combine it with other conditions
        assert.equal(render("@if[m:isPublic && m:guests.Any($g => $g.name = Mary || $g.age > 90)]yes@endif"), "yes");
        assert.equal(render("@if[m:title=Other || m:guests.Any($g => $g.name = Mary && $g.age > 90)]yes@endif"), "");
    });

    test("QuantifierParameterIsScopedToTheLambda", () => {
        assert.match(errors("@if[m:guests.Any($g => $g.age > 40)]@[$g.name]@endif"), /\$g/);
        assert.equal(errors("@if[m:guests.Any($g => $g.age > 40)]yes@endif@foreach[m:guests] as $g@[$g.name]@endforeach"), "");
    });

    test("QuantifierParameterIsScopedToTheLambdaWhenSynchronizing", async () => {
        // The same parameter name over another collection, in a nested @if and next to it
        const template = "@if[m:guests.Any($g => $g.age>40)]@if[m:owners.Any($g => $g.age>40)]yes@endif@endif" +
            "@if[m:guests.Any($g => $g.age>40) && m:owners.Any($g => $g.age>40)]yes@endif";

        const sc = new TemplateSynchronizationContext(null!, null!, new StringDistance(), undefined, MeetingModel);

        assert.equal(await TextTemplateParser.synchronize(template, sc), template);
    });

    test("AnyKeywordIsRejected", () => {
        assert.match(errors("@any[m:guests]yes@endany"), /no longer supported/);
    });

    test("ParseErrors", () => {
        assert.notEqual(errors("@if[m:isPublic]never closed"), "");
        assert.notEqual(errors("closed but never opened @endif"), "");
        assert.notEqual(errors("@[$undefined.name]"), "");
        assert.notEqual(errors("@if[m:guests.Any(no lambda)]yes@endif"), "");
    });

    test("a collection value is joined by comma", () => {
        const model = Object.assign(kickoff(), { tags: ["a", "b"] });

        assert.equal(render("@[m:tags]", model), "a, b");
    });
});

// LEGACY MODE: a Signum template spells entity members PascalCase, and its MList<T> yields the element
// where altea has a `@part` row holding it in a `@valueField`.

@part
class TemplateProductEntity extends Entity {
    name: string;

    @format("N2")
    price: number;
}

@part
class TemplateOrderEntity_Product extends Entity {
    @backReference
    order: Lite<TemplateOrderEntity>;

    rowOrder: number;

    @valueField
    product: TemplateProductEntity;
}

@reflect
class TemplateOrderEntity extends Entity {
    code: string;

    @format("N2")
    total: number;

    products: TemplateOrderEntity_Product[] = [];
}

class OrderMailModel {
    Order: TemplateOrderEntity | null = null;
    FirstName: string | null = null;
}

function product(name: string, price: number, rowOrder: number): TemplateOrderEntity_Product {
    return Object.assign(new TemplateOrderEntity_Product(), {
        rowOrder,
        product: Object.assign(new TemplateProductEntity(), { name, price }),
    });
}

function order(): TemplateOrderEntity {
    return Object.assign(new TemplateOrderEntity(), {
        code: "A-1",
        total: 3,
        products: [product("Pen", 1.5, 0), product("Ink", 2, 1)],
    });
}

function renderMail(template: string): string {
    const block = TextTemplateParser.parse(template, undefined, OrderMailModel);
    const p = new TextTemplateParameters(null, "en", undefined);
    p.model = Object.assign(new OrderMailModel(), { Order: order(), FirstName: "Ann" });
    return block.print(p);
}

function renderOrder(template: string): string {
    const block = TextTemplateParser.parse(template, undefined, TemplateOrderEntity);
    const p = new TextTemplateParameters(null, "en", undefined);
    p.model = order();
    return block.print(p);
}

for (const legacy of [true, false])
    describe(`Signum member paths (${legacy ? "legacy" : "full"} mode)`, () => {
        beforeEach(() => setLegacyPropertyPaths(legacy));
        afterEach(() => setLegacyPropertyPaths(false));

        test("a PascalCase entity member", () => {
            assert.equal(renderMail("@[m:Order.Code]"), legacy ? "A-1" : "");
        });

        test("altea's own spelling and a model's PascalCase member", () => {
            assert.equal(renderMail("@[m:FirstName] @[m:Order.code]"), "Ann A-1");
        });

        test("a step through the row's @valueField", () => {
            assert.equal(renderMail("@foreach[m:Order.Products] as $p@[$p.Name];@endforeach"), legacy ? "Pen;Ink;" : "");
        });

        test("the row and its @valueField stay reachable", () => {
            assert.equal(renderMail("@foreach[m:Order.products] as $p@[$p.rowOrder]=@[$p.product.name];@endforeach"), "0=Pen;1=Ink;");
        });

        test("a missing member is empty", () => {
            assert.equal(renderMail("@[m:Order.DoesNotExist]"), "");
        });

        test("the declared format of a PascalCase member", () => {
            assert.equal(renderOrder("@[m:Total]"), legacy ? "3.00" : "");
            assert.equal(renderOrder("@[m:total]"), "3.00");
        });
    });
