import { reflect, init } from "@altea/altea/data/reflection";
import { Entity, EmbeddedEntity, MixinEntity, ModelEntity, type Type } from "@altea/altea/data/entity";
import { Lite } from "@altea/altea/data/lite";
import { entity, implementedBy, implementedByAll, unit, quoted, index, legacyPropertyRoute } from "@altea/altea/data/decorators";
import { stringLengthValidator } from "@altea/altea/data/validators";
import { Temporal, type int, type uuid } from "@altea/altea/data/basics";
import { Clock } from "@altea/altea/data/utils/clock";
import { msg } from "@altea/altea/data/utils/localization";
import { registerEnum } from "@altea/altea/data/registration";
import type { ExecuteSymbol, DeleteSymbol, ConstructSymbol, From } from "@altea/altea/data/operations";
import { SimpleTaskSymbol } from "@altea/altea-scheduler/data/Scheduler";
import { ProcessAlgorithmSymbol } from "@altea/altea-processes/data/Processes";
import { UserEntity } from "@altea/altea-auth/data/User";
import { WorkflowEntity, type IWorkflowNodeEntity } from "./Workflow";
import { WorkflowActivityEntity, WorkflowEventEntity } from "./WorkflowNodes";
import { CaseEntity, CaseTagTypeEntity, CaseMainEntity } from "./Case";
// A value import, and a real ESM cycle (CaseNotification.ts needs CaseActivityEntity back): the transformer
// needs the runtime binding to emit `() => CaseNotificationEntity` for the field type, so `import type` is
// NOT an option. Safe because nothing dereferences it at module-evaluation time.
import { CaseNotificationEntity, CaseNotificationState } from "./CaseNotification";
import type { WorkflowEventTaskEntity } from "./WorkflowEventTask";
import { Enum } from "@altea/altea/data/enum";
import type { IQuery } from "@altea/altea/data/iquery";

// Port of Signum.Workflow's CaseActivity.cs + CaseActivityMixin.cs — see port/Workflow.md.
//
// A CASE ACTIVITY is one STEP of a case:
// which workflow node it is at, when it started, and (once done) who finished it, how and with what decision.
// The chain of `previous` links is the case's history and what the case-flow diagram draws.
//
// altea divergences:
//  - `State` is a C# PROPERTY with an `[ExpressionField]` twin there, so it can be both queried and read
//    in memory (and it answers `New` for an unsaved entity, which no SQL expression could). altea keeps it
//    ONE member: `@quoted(<function expression>)` is the `[ExpressionField]` analogue — the expression
//    written out because the body diverges from it. See the member.
//  - `Duration` stays a `double?` of MINUTES (an average-able number, not a Duration).
//  - it is computed in a schema `preSaving` event, since there is no entity-level
//    PreSaving OVERRIDE — the hook is a schema event list (`entityEvents(T).preSaving`) — so the same body is
//    registered in CaseActivityLogic.start. An entity `preSaving()` method here would simply never run.

@reflect
export class ScriptExecutionEmbedded extends EmbeddedEntity {
    nextExecution: Temporal.PlainDateTime;
    retryCount: int;
    /** Which script-runner pass claimed this activity (a stamp, so two runners cannot both take
     *  the same row). */
    processIdentifier: uuid | null;
}

export enum DoneType {
    Next,
    Jump = 3,
    Timeout,
    ScriptSuccess,
    ScriptFailure,
    Recompose,
}
registerEnum(DoneType);

export enum CaseActivityState {
    /** Never stored — an unsaved activity. The `markAsNotMapped` below is
     *  altea's spelling of the same thing. */
    New,
    Pending,
    Done,
}
registerEnum(CaseActivityState);
Enum.markAsNotMapped(CaseActivityState, CaseActivityState.New);

// The two filtered indexes on the include (`.withIndex(a => new { a.scriptExecution!.processIdentifier },
// a => a.DoneDate == null)` and the same for NextExecution) — the two lookups the script runner does on
// every pass, over the tiny slice of rows that are still pending.
@index<CaseActivityEntity>(q(a => [a.scriptExecution!.processIdentifier]), q(a => a.doneDate == null))
@index<CaseActivityEntity>(q(a => [a.scriptExecution!.nextExecution]), q(a => a.doneDate == null))
@entity("System", "Transactional")
export class CaseActivityEntity extends Entity {

    case: CaseEntity;

    @implementedBy(() => [WorkflowActivityEntity, WorkflowEventEntity])
    workflowActivity: IWorkflowNodeEntity;

    /** The node's name AT THE TIME — kept so history survives a rename or a replacement. */
    @stringLengthValidator({ min: 3, max: 255 })
    originalWorkflowActivityName: string;

    startDate: Temporal.PlainDateTime = Clock.now;

    previous: Lite<CaseActivityEntity> | null;

    @stringLengthValidator({ multiLine: true })
    note: string | null;

    doneDate: Temporal.PlainDateTime | null;

    @unit("min")
    duration: number | null;

    doneBy: Lite<UserEntity> | null;

    doneType: DoneType | null;

    doneDecision: string | null;

    scriptExecution: ScriptExecutionEmbedded | null;

    /** The duration so far for an activity that is still pending. */
    @legacyPropertyRoute
    @quoted
    durationRealTime(): number | null {
        return this.duration ?? this.startDate.until(Clock.now, { largestUnit: "minute" }).total({ unit: "minute" });
    }

    @legacyPropertyRoute
    @quoted
    durationRatio(): number | null {
        return this.duration == null ? null
            : this.duration / (this.workflowActivity as WorkflowActivityEntity).estimatedDuration!;
    }

    @legacyPropertyRoute
    @quoted
    durationRealTimeRatio(): number | null {
        return this.durationRealTime() == null ? null
            : this.durationRealTime()! / (this.workflowActivity as WorkflowActivityEntity).estimatedDuration!;
    }

    /**
     * Signum's `State` property, both halves of it. The BODY answers for an unsaved activity —
     * `New`, which is not a stored state and which no SQL expression could produce — while the
     * expression handed to `@quoted` is `StateExpression`, the one Signum's
     * `[ExpressionField("StateExpression")]` points at.
     *
     * Written out rather than quoted from the body for exactly that reason. It is what the operation
     * state machine selects (`g.GetState`), and that selector is not only CALLED: it is lowered to
     * SQL by the contextual can-execute `GROUP BY` (operationLogic.distinctStates), by the
     * `[Operations]` query token (tokenExpressions) and by @altea/altea-map's operation map. A member
     * with no quoted tree is invisible to all three.
     */
    @legacyPropertyRoute
    @quoted(function (this: CaseActivityEntity): CaseActivityState {
        return this.doneDate != null ? CaseActivityState.Done : CaseActivityState.Pending;
    })
    state(): CaseActivityState {
        if (this.isNew)
            return CaseActivityState.New;
        return this.doneDate != null ? CaseActivityState.Done : CaseActivityState.Pending;
    }

    @quoted
    toString(): string {
        return (this.workflowActivity + " " + this.doneBy).trim();
    }
}

/** Implemented in server/CaseActivityLogic.ts. */
export interface CaseActivityEntity {
    notifications(): IQuery<CaseNotificationEntity>;
    executedTimers(): IQuery<CaseActivityExecutedTimerEntity>;
    lastExecutedTimer(we: Lite<WorkflowEventEntity>): Promise<CaseActivityExecutedTimerEntity | null>;
    nextActivities(): IQuery<CaseActivityEntity>;
    workflow(): WorkflowEntity;
}

export namespace CaseActivityOperation {
    export const CreateCaseActivityFromWorkflow: ConstructSymbol<CaseActivityEntity, From<WorkflowEntity>> = init();
    export const CreateCaseFromWorkflowEventTask: ConstructSymbol<CaseEntity, From<WorkflowEventTaskEntity>> = init();
    export const Register: ExecuteSymbol<CaseActivityEntity> = init();
    export const Delete: DeleteSymbol<CaseActivityEntity> = init();
    export const Next: ExecuteSymbol<CaseActivityEntity> = init();
    export const Jump: ExecuteSymbol<CaseActivityEntity> = init();
    export const FreeJump: ExecuteSymbol<CaseActivityEntity> = init();
    export const Timer: ExecuteSymbol<CaseActivityEntity> = init();
    export const MarkAsUnread: ExecuteSymbol<CaseActivityEntity> = init();
    export const Undo: ExecuteSymbol<CaseActivityEntity> = init();
    export const ResetToCaseActivity: ExecuteSymbol<CaseActivityEntity> = init();
    export const ScriptExecute: ExecuteSymbol<CaseActivityEntity> = init();
    export const ScriptScheduleRetry: ExecuteSymbol<CaseActivityEntity> = init();
    export const ScriptFailureJump: ExecuteSymbol<CaseActivityEntity> = init();
}

export namespace CaseActivityTask {
    /** The scheduled sweep that fires whatever timer is due. */
    export const Timeout: SimpleTaskSymbol = init();
}

export namespace CaseActivityProcessAlgorithm {
    /** The process that actually executes the timers the sweep found, one activity per line. */
    export const Timeout: ProcessAlgorithmSymbol = init();
}

/** One row per firing of a BoundaryForkTimer, which is how
 *  `runRepeatedly` knows when it last fired. */
@entity("System", "Transactional")
export class CaseActivityExecutedTimerEntity extends Entity {

    creationDate: Temporal.PlainDateTime = Clock.now;

    caseActivity: Lite<CaseActivityEntity>;

    boundaryEvent: Lite<WorkflowEventEntity>;
}

/**
 * The composite the Inbox's "Activity" column renders: the activity, its
 * notification's personal remarks and the case's tags, in one cell.
 *
 * `int Alerts` (the count of the current user's active alerts on the activity) is DROPPED: this module
 * does not depend on @altea/altea-alert.
 */
@reflect
export class ActivityWithRemarks extends ModelEntity {
    workflowActivity: Lite<WorkflowActivityEntity> | null;
    case: Lite<CaseEntity>;
    caseActivity: Lite<CaseActivityEntity> | null;
    notification: Lite<CaseNotificationEntity> | null;
    remarks: string | null;
    tags: CaseTagTypeEntity[];
}

// ---- The mixin ------------------------------------------------------------------------------------------

/**
 * Stamps whatever an activity produces (an email, an SMS) with the activity it
 * was produced in, so a message can be traced back to its step.
 *
 * altea divergences:
 *  - a mixin's fields are INLINED onto the owner (see @altea/altea-diff-log's DiffLogMixin), so the column is
 *    the owner's own `case_activity_id`; reading it through `entity.mixin(CaseActivityMixin)` still works and
 *    is what the port does.
 *  - Signum sets the field in the mixin's CONSTRUCTOR from `WorkflowActivityInfo.Current`; the mixin
 *    field initializers only run in the `create()` FACTORY (a `new Owner()` leaves them undefined), and the
 *    ambient activity lives in the SERVER's WorkflowActivityInfo, which the data layer cannot see. So the
 *    stamping is done by CaseActivityLogic, which hooks the owner type's save.
 */
@reflect
export class CaseActivityMixin extends MixinEntity {
    caseActivity: Lite<CaseActivityEntity> | null = null;
}

// ---- The Inbox row model ---------------------------------------------------------------------------------

/**
 * The Inbox's row shape. Signum projects an ANONYMOUS type (`DynamicQueryCore.Auto(from cn in … select new
 * { … })`); altea's projected queries need a declared ModelEntity, the shape the RemoteEmails port
 * established. Its `entity` member is the row identity — the CASE ACTIVITY, not the notification, so opening
 * a row opens the activity.
 *
 * It lives in data/ rather than beside the query registration (server/CaseActivityLogic), because the CLIENT
 * needs its property routes: the Inbox's Finder settings name columns by token, and a token is resolved from
 * the row model's own reflection metadata.
 *
 * It is ALSO the query's NAME, where Signum uses an enum member (`CaseActivityQuery.Inbox`) and
 * describes its columns through an anonymous `Select` + `ColumnDisplayName` calls; altea has no
 * QueryDescription, so a manual query's name IS its row type and each caption is the field's own
 * `@niceName` — the shape altea-auth-azuread's two directory searches established. The URL is therefore
 * `/find/InboxRowModel` rather than `/find/Inbox`.
 */
@reflect
export class InboxRowModel extends ModelEntity {
    entity: Lite<CaseActivityEntity>;
    startDate: Temporal.PlainDateTime;
    workflow: Lite<WorkflowEntity>;
    activity: ActivityWithRemarks;
    @implementedByAll
    mainEntity: Lite<CaseMainEntity>;
    sender: Lite<UserEntity> | null;
    senderNote: string | null;
    state: CaseNotificationState;
    actor: Lite<Entity>;
    user: Lite<UserEntity>;
}

// ---- Messages -------------------------------------------------------------------------------------------

export const CaseActivityMessage = {
    CaseContainsOtherActivities: msg(),
    NoNextConnectionThatSatisfiesTheConditionsFound: msg(),
    CaseIsADecompositionOf0: msg("Case is a decomposition of {0}"),
    From0On1: msg("From {0} on {1}"),
    DoneBy0On1: msg("Done by {0} on {1}"),
    PersonalRemarksForThisNotification: msg(),
    TheActivity0RequiresToBeOpened: msg("The activity '{0}' requires to be opened"),
    NoOpenedOrInProgressNotificationsFound: msg(),
    NextActivityAlreadyInProgress: msg(),
    NextActivityOfDecompositionSurrogateAlreadyInProgress: msg(),
    Only0CanUndoThisOperation: msg("Only '{0}' can undo this operation"),
    Activity0HasNoJumps: msg("Activity '{0}' has no jumps"),
    Activity0HasNoTimers: msg("Activity '{0}' has no timeout"),
    ThereIsNoPreviousActivity: msg(),
    OnlyForScriptWorkflowActivities: msg(),
    Pending: msg(),
    NoWorkflowActivity: msg(),
    ImpossibleToDeleteCaseActivity0OnWorkflowActivity1BecauseHasNoPreviousActivity:
        msg("Impossible to delete Case Activity {0} (on Workflow Activity '{1}') because has no previouos activity"),
    LastCaseActivity: msg(),
    CurrentUserHasNotification: msg(),
    NoNewOrOpenedOrInProgressNotificationsFound: msg(),
    NoActorsFoundToInsertCaseActivityNotifications: msg(),
    ThereAreInprogressActivities: msg(),
    ShowHelp: msg(),
    HideHelp: msg(),
    CanceledCase: msg(),
    AlreadyFinished: msg(),
    NotCanceled: msg(),
    ResetToCaseActivityIsNotSupportedForDecomposedCases:
        msg("Reset to this activity is not supported because a decomposition that already created subcases "
            + "comes after it. Reset to an activity at or after the decomposition instead."),
    ResetToCaseActivityRequiresAnOpenSubCase:
        msg("Reset to a decomposition is only possible while at least one of its subcases is not finished."),
    AreYouSureYouWantToResetTheCaseBackToTheSelectedActivity:
        msg("Are you sure you want to reset the case back to the selected activity? The case will be reopened "
            + "if closed, all later activities will be undone (kept as history) and a new pending activity "
            + "will be created."),
};
