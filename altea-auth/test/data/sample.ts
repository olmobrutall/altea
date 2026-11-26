import { init, reflect } from "@altea/altea/data/reflection";
import { Entity, ModelEntity } from "@altea/altea/data/entity";
import { Lite } from "@altea/altea/data/lite";
import { entity, part, uniqueIndex, quoted, backReference, implementedByAll } from "@altea/altea/data/decorators";
import { stringLengthValidator } from "@altea/altea/data/validators";
import { type int, toInt } from "@altea/altea/data/basics";
import type { ExecuteSymbol, DeleteSymbol } from "@altea/altea/data/operations";
import { TypeConditionSymbol } from "@altea/altea-auth/data/Rules";

// A tiny, purpose-built domain for the authorization test suite (the altea analog of
// Signum.Test.Environment's own entities). One entity, one hidable property, one boolean that drives two
// mutually-exclusive row-level type conditions, and two operations — enough to exercise every dimension
// (type / property / operation / query) plus type conditions and the cross-role merge.

@entity("Main", "Master")
export class SampleEntity extends Entity {
    @uniqueIndex
    @stringLengthValidator({ min: 1, max: 100 })
    name: string;

    // The property that property-authorization hides / makes read-only per role.
    secret: string = "";

    // Drives the row-level type conditions below: Confidential ⇔ true, Public ⇔ false.
    confidential: boolean = false;

    value: int = toInt(0);

    // Owned parts (Sample ← Panel[] ← Widget[]) — exercise the part-ownership inheritance + chaining.
    panels: SamplePanelEntity[];

    @quoted
    toString(): string {
        return this.name;
    }
}

// The row of a query with no table of its own (a manual / projected query, as altea-workflow's Inbox): its
// Entity column is `entity`, so a role's default for the query follows SampleEntity's readability.
@reflect
export class SampleListRowModel extends ModelEntity {
    entity: Lite<SampleEntity>;
    name: string;
}

// A Part of SampleEntity (array/back-reference). Hidden from the Type-Auth grid; inherits Sample's rules.
@part
export class SamplePanelEntity extends Entity {
    @backReference sample: Lite<SampleEntity>;
    title: string = "";
    secret: string = "";
    // A part of a part → tests the ownership CHAIN Widget → Panel → Sample.
    widgets: SampleWidgetEntity[];
}

@part
export class SampleWidgetEntity extends Entity {
    @backReference panel: Lite<SamplePanelEntity>;
    caption: string = "";
}

// The namespace name matters: OperationAuthLogic
// derives a type's operations from the `<Type>Operation.<Member>` key convention, so these become
// "SampleOperation.Save" / "SampleOperation.Delete" — attached to the "Sample" type.
export namespace SampleOperation {
    export const Save: ExecuteSymbol<SampleEntity> = init();
    export const Delete: DeleteSymbol<SampleEntity> = init();
}

/**
 * A stand-in for OperationLogEntity, for the QUERY-AUDITOR condition: ONE table holding rows
 * ABOUT other entities, so "may this role read a log row" is really "may it read the row the log is
 * about" — and that can only be decided from the query the caller wrote. See
 * SampleLogTypeCondition.FilteringByTarget and TypeConditionLogic.registerWhenAlreadyFilteringBy.
 *
 * `target` is @implementedByAll, as OperationLogEntity.target is: a log row can be about anything.
 */
@entity("System", "Transactional")
export class SampleLogEntity extends Entity {
    @implementedByAll target: Lite<Entity> | null = null;

    @stringLengthValidator({ min: 1, max: 100 })
    action: string;

    @quoted
    toString(): string {
        return this.action;
    }
}

// The condition on SampleLogEntity, registered as a QUERY AUDITOR (
// OperationLogTypeCondition.FilteringByTarget).
export namespace SampleLogTypeCondition {
    export const FilteringByTarget: TypeConditionSymbol = init();
}

// Row-level type conditions on SampleEntity (evaluated in-memory by the engine tests, and lowered to SQL
// by the query-filter path). Public and Confidential partition SampleEntity by the `confidential` flag.
export namespace SampleTypeCondition {
    export const Public: TypeConditionSymbol = init();
    export const Confidential: TypeConditionSymbol = init();
    // A DB-ONLY condition (registered without an in-memory predicate) — exercises the fillTypeConditions
    // SQL evaluation path, unlike Public / Confidential which are registerCompile'd.
    export const HighValue: TypeConditionSymbol = init();
}
