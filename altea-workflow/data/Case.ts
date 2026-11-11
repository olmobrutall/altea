import { reflect, init } from "@altea/altea/data/reflection";
import { Entity, ModelEntity } from "@altea/altea/data/entity";
import { Lite } from "@altea/altea/data/lite";
import { entity, implementedBy, implementedByAll, format, uniqueIndex, quoted } from "@altea/altea/data/decorators";
import { stringLengthValidator, noRepeatValidator } from "@altea/altea/data/validators";
import { Temporal } from "@altea/altea/data/basics";
import { Clock } from "@altea/altea/data/utils/clock";
import { msg } from "@altea/altea/data/utils/localization";
import { registerEnum } from "@altea/altea/data/registration";
import type { ExecuteSymbol, DeleteSymbol } from "@altea/altea/data/operations";
import type { IUserEntity } from "@altea/altea/data/security";
import { UserEntity } from "@altea/altea-auth/data/User";
import type { IQuery } from "@altea/altea/data/iquery";
import { WorkflowEntity } from "./Workflow";
import type { CaseActivityEntity } from "./CaseActivity";

// Port of Signum.Workflow's Case.cs — see port/Workflow.md.
//
// A CASE is one RUN of a workflow over one MAIN ENTITY. The main entity
// is the app's own business object (an order, a request), reached through `CaseMainEntity`; the case adds
// the history, the tags and the parent link that decompositions need.

/**
 * The base an app entity EXTENDS to be workflow-able (Signum's ICaseMainEntity interface). Registered with
 * `sb.include(X).withWorkflow(…)`, which is what supplies the constructor and the save.
 *
 * An abstract CLASS, not an interface, so the expressions Signum registers on the interface (its extension
 * methods, implemented in server/CaseActivityLogic.ts) are registered once here and reach every main entity
 * through the class chain. Never included: no table, no type row.
 */
@reflect
export abstract class CaseMainEntity extends Entity {
}

/** Signum's extension methods on ICaseMainEntity (CaseActivityLogic.cs), implemented in server/CaseActivityLogic.ts. */
export interface CaseMainEntity {
    caseActivities(): IQuery<CaseActivityEntity>;
    cases(): IQuery<CaseEntity>;
    lastCaseActivity(): Promise<CaseActivityEntity | null>;
    /** Does the CURRENT user have a notification on any of them? (the "in my inbox" column) */
    currentUserHasNotification(): Promise<boolean>;
}

@entity("System", "Transactional")
export class CaseEntity extends Entity {

    workflow: WorkflowEntity;

    /** Set when this case was spawned by a Decomposition / CallWorkflow activity of another case. */
    parentCase: Lite<CaseEntity> | null;

    @stringLengthValidator({ min: 1, max: 100 })
    description: string;

    /** Any app entity may be the subject of a case, so this is genuinely open. */
    @implementedByAll
    mainEntity: CaseMainEntity;

    startDate: Temporal.PlainDateTime = Clock.now;

    finishDate: Temporal.PlainDateTime | null;

    // An EXPRESSION
    // over a column of this same row, so it is expanded inline and the table has no ToStr column.
    @quoted
    toString(): string {
        return this.description;
    }
}

/** Implemented in server/CaseActivityLogic.ts. */
export interface CaseEntity {
    caseActivities(): IQuery<CaseActivityEntity>;
    tags(): IQuery<CaseTagEntity>;
    subCases(): IQuery<CaseEntity>;
    /** The activity of the PARENT case that spawned this one. */
    decompositionSurrogateActivity(): Promise<CaseActivityEntity>;
}

export namespace CaseOperation {
    export const SetTags: ExecuteSymbol<CaseEntity> = init();
    export const Cancel: ExecuteSymbol<CaseEntity> = init();
    export const Reactivate: ExecuteSymbol<CaseEntity> = init();
    export const Delete: DeleteSymbol<CaseEntity> = init();
}

// ---- Tags -----------------------------------------------------------------------------------------------

@entity("Main", "Master")
export class CaseTagTypeEntity extends Entity {

    @uniqueIndex
    @stringLengthValidator({ min: 2, max: 100 })
    name: string;

    @format("Color")
    @stringLengthValidator({ min: 3, max: 12 })
    color: string;

    @quoted

    toString(): string {
        return this.name;
    }
}

export namespace CaseTagTypeOperation {
    export const Save: ExecuteSymbol<CaseTagTypeEntity> = init();
}

@entity("System", "Transactional")
export class CaseTagEntity extends Entity {

    creationDate: Temporal.PlainDateTime = Clock.now;

    case: Lite<CaseEntity>;

    tagType: CaseTagTypeEntity;

    // Signum's `[ImplementedBy(typeof(UserEntity))] Lite<IUserEntity>`. No implementations are named
    // here, so this module needs no reference to altea-auth; the app widens it in its EntityOverrides
    // (the same accommodation ExceptionEntity.user and OperationLogEntity.user make).
    @implementedBy(() => [])
    createdBy: Lite<IUserEntity>;
}

/** What the "Set tags" operation edits: the tags now, plus the tags it started from (so the operation can
 *  tell removals from "someone else added it meanwhile"). A MODEL, so plain arrays. */
@reflect
export class CaseTagsModel extends ModelEntity {
    @noRepeatValidator()
    caseTags: CaseTagTypeEntity[];

    @noRepeatValidator()
    oldCaseTags: CaseTagTypeEntity[];
}

// ---- The case-flow color scale --------------------------------------------------------------------------

/** What the case-flow diagram shades an activity's duration against. UI-only (Signum marks it
 *  `[InTypeScript(true), DescriptionOptions(Members)]`), but registered so its members are translatable. */
export enum CaseFlowColor {
    CaseMaxDuration,
    AverageDuration,
    EstimatedDuration,
}
registerEnum(CaseFlowColor);

export const CaseMessage = {
    DeleteMainEntity: msg("Delete Main Entity"),
    DoYouWAntToAlsoDeleteTheMainEntity0: msg("Do you want to also delete the main entity: {0}"),
    DoYouWAntToAlsoDeleteTheMainEntities: msg("Do you want to also delete the main entities?"),
    SetTags: msg(),
};
