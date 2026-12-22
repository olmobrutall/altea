import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { LiteImp, registerCustomLite } from "@altea/altea/data/lite";
import type { Lite } from "@altea/altea/data/lite";
import type { PrimaryKey } from "@altea/altea/data/entity";
import { planLiteColumns } from "../../server/LiteColumnsFinder";
import { escapedObjectName } from "../../server/CachedTable";
import { ObjectName, SchemaName, defaultDatabaseName, defaultSchemaName } from "@altea/altea/server/schema/objectName";
import { reflect } from "@altea/altea/data/reflection";
import { Entity, MixinEntity } from "@altea/altea/data/entity";
import { entity, mixin, quoted } from "@altea/altea/data/decorators";
import {
    CountryEntity, CurrencyEntity, DepartmentEntity, EmployeeEntity, EmployeeLite, OrderEntity,
} from "../data/shop";

// A display string over MIXIN fields (BPMPortal's `UserEntity.toString` reads `mixin(UserMixin).firstName`).
// Local to this offline schema, so the DB-backed suite's generated schema does not change.
@reflect
class PersonNameMixin extends MixinEntity {
    firstName: string = "";
    lastName: string = "";
}

@entity("Main", "Transactional")
@mixin(() => [PersonNameMixin])
class MixinNamedEntity extends Entity {
    code: string = "";
    secret: string = "";

    @quoted toString(): string { return `${this.mixin(PersonNameMixin).firstName} ${this.mixin(PersonNameMixin).lastName}`; }
}

// The column planner in isolation — NO DATABASE. It decides how few columns a semi-cached `Lite<T>` needs,
// which is what keeps a cached `Country → Lite<Employee>` from dragging Employee (and Employee's own
// references, and theirs…) into memory.

// An offline schema: `include` + `complete` need no connector, so the Tables (and therefore the columns)
// are available without touching a database.
const sb = new SchemaBuilder();
sb.include(CountryEntity);
sb.include(CurrencyEntity);
sb.include(EmployeeEntity);
sb.include(OrderEntity);
sb.include(DepartmentEntity);
sb.include(MixinNamedEntity);
sb.complete();

const columnNames = (type: Parameters<typeof planLiteColumns>[0]): string[] =>
    planLiteColumns(type, sb.schema.table(type), undefined).columns.map(c => c.name).sort();

describe("LiteColumnsFinder", () => {

    test("a @quoted toString() over one member needs exactly that column", () => {
        const table = sb.schema.table(CountryEntity);
        assert.deepEqual(columnNames(CountryEntity), [table.fields["name"].field.columns()[0].name]);
    });

    test("a HAND-WRITTEN toString() needs the ToStr column, and nothing else", () => {
        const plan = planLiteColumns(CurrencyEntity, sb.schema.table(CurrencyEntity), undefined);
        assert.equal(plan.usesToStrColumn, true);
        assert.deepEqual(plan.columns.map(c => c.name), [sb.schema.table(CurrencyEntity).toStrColumn!.name]);
    });

    test("a custom lite needs its own columns plus whatever its toString() reads", () => {
        const table = sb.schema.table(EmployeeEntity);
        // `e => new EmployeeLite(e.id, e.toString(), e.email)` — toString() is @quoted over `name`, so the
        // set is {id, name, email}: NOT secretNotes, NOT the department FK.
        assert.deepEqual(columnNames(EmployeeEntity), [
            table.primaryKey.column.name,
            table.fields["email"].field.columns()[0].name,
            table.fields["name"].field.columns()[0].name,
        ].sort());
    });

    test("a semi type with a hand-written toString() caches only its ToStr column", () => {
        const plan = planLiteColumns(OrderEntity, sb.schema.table(OrderEntity), undefined);
        assert.equal(plan.usesToStrColumn, true);
        assert.deepEqual(plan.columns.map(c => c.name), [sb.schema.table(OrderEntity).toStrColumn!.name]);
        assert.ok(!plan.columns.some(c => /total/i.test(c.name)));
    });

    test("a toString() over mixin fields needs exactly those mixin columns, and builds from them", () => {
        const table = sb.schema.table(MixinNamedEntity);
        const plan = planLiteColumns(MixinNamedEntity, table, undefined);
        assert.equal(plan.usesToStrColumn, false);
        const mixinFields = Object.values(table.mixins)[0]!.fields;
        assert.deepEqual(plan.columns.map(c => c.name).sort(), [
            mixinFields["firstName"]!.field.columns()[0]!.name,
            mixinFields["lastName"]!.field.columns()[0]!.name,
        ].sort());

        // The partial entity CachedTableLite builds: mixin fields set by their bare name.
        const partial = new MixinNamedEntity();
        (partial as { id: PrimaryKey }).id = 7 as PrimaryKey;
        partial.isNew = false;
        (partial as unknown as Record<string, unknown>)["firstName"] = "Ada";
        (partial as unknown as Record<string, unknown>)["lastName"] = "Lovelace";
        assert.equal(plan.build(partial).toString(), "Ada Lovelace");
    });

    test("cache SQL escapes a reserved-word table name (auth.User)", () => {
        const name = new ObjectName("User", new SchemaName("auth", defaultDatabaseName));
        assert.equal(escapedObjectName(name, false), "auth.[User]");
        assert.equal(escapedObjectName(name, true), "auth.\"User\"");
        assert.equal(escapedObjectName(new ObjectName("Country", defaultSchemaName), false), "Country");
    });

    test("reading a reference's id needs only its FK column (renew's UserLite photoSuffix)", () => {
        // `e.dept == null ? null : e.dept!.id.toString()` — the shape renew's custom UserLite uses for the
        // practice id. The id IS the FK column, so nothing is navigated.
        class DepartmentIdLite extends LiteImp<EmployeeEntity> {
            constructor(id: PrimaryKey, toStr: string, readonly departmentId: string | null) {
                super(id, EmployeeEntity, toStr);
            }
            static isCompatible(): boolean { return false; }
            static fromJson(json: Record<string, unknown>): Lite<EmployeeEntity> {
                return new DepartmentIdLite(json.id as PrimaryKey, "", null);
            }
        }
        registerCustomLite(EmployeeEntity, DepartmentIdLite,
            q(e => new DepartmentIdLite(e.id, e.toString(), e.department == null ? null : e.department!.id.toString())), false);

        const table = sb.schema.table(EmployeeEntity);
        const plan = planLiteColumns(EmployeeEntity, table, DepartmentIdLite);
        const deptColumn = table.fields["department"]!.field.columns()[0]!;
        assert.ok(plan.columns.includes(deptColumn));
        assert.ok(!plan.columns.some(c => c.referenceTable === sb.schema.table(DepartmentEntity) && c !== deptColumn));

        // The partial entity CachedTableLite builds: the reference as a Lite made from the FK value.
        const partial = new EmployeeEntity();
        (partial as { id: PrimaryKey }).id = 3 as PrimaryKey;
        partial.isNew = false;
        (partial as unknown as Record<string, unknown>)["name"] = "Ada";
        (partial as unknown as Record<string, unknown>)["department"] = new LiteImp(12 as PrimaryKey, DepartmentEntity, "");
        assert.equal((plan.build(partial) as DepartmentIdLite).departmentId, "12");
    });

    describe("refusals (loud at startup, never a silently wrong lite)", () => {
        // A second, NON-default custom lite that navigates a reference. Registering it is harmless (nothing
        // asks for it); planning it must fail.
        class NavigatingLite extends LiteImp<EmployeeEntity> {
            constructor(id: PrimaryKey, toStr: string, readonly department: string) {
                super(id, EmployeeEntity, toStr);
            }
            static isCompatible(): boolean { return false; }
            static fromJson(json: Record<string, unknown>): Lite<EmployeeEntity> {
                return new NavigatingLite(json.id as PrimaryKey, "", "");
            }
        }
        registerCustomLite(EmployeeEntity, NavigatingLite,
            q(e => new NavigatingLite(e.id, e.toString(), e.department.entity.name)), false);

        test("navigating a reference is refused", () => {
            assert.throws(
                () => planLiteColumns(EmployeeEntity, sb.schema.table(EmployeeEntity), NavigatingLite),
                /Cannot cache the Lite of 'EmployeeEntity'[\s\S]*department/,
            );
        });
    });
});
