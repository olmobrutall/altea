import "@altea/altea/server"; // installs save()/toLite()
import "@altea/altea/server/dynamicQuery/fluentIncludeQuery"; // FluentInclude.withQuery
import { type FluentStateMachine } from "@altea/altea/server/fluentOperations";
import type { SchemaBuilder } from "@altea/altea/server/schema";
import { PropertyRouteLogic } from "@altea/altea/server/propertyRouteLogic";
import type { FluentInclude } from "@altea/altea/server/schema/fluentInclude";
import { table } from "@altea/altea/server/table";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { SemiSymbolLogic } from "@altea/altea/server/semiSymbolLogic";
import { UserHolder } from "@altea/altea/server/userHolder";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { withQuoted } from "@altea/altea/data/decorators";
import type { IQuery } from "@altea/altea/data/iquery";
import type { Query } from "@altea/altea/server/query";
import { Entity, type Type } from "@altea/altea/data/entity";
import type { Lite } from "@altea/altea/data/lite";
import { Clock } from "@altea/altea/data/utils/clock";
import { Temporal } from "@altea/altea/data/basics";
import { UserEntity } from "@altea/altea-auth/data/User";
import type { TypeConditionSymbol } from "@altea/altea-auth/data/Rules";
import { TypeConditionLogic } from "@altea/altea-auth/server/TypeConditionLogic";
import {
    AlertEntity, AlertOperation, AlertState, AlertTypeSymbol, AlertTypeOperation, AlertMessage, AlertCurrentState,
} from "../data/Alert";
import { Enum } from "@altea/altea/data/enum";
import { AlertsServer } from "./AlertsServer";

// Port of Signum.Alerts' AlertLogic.cs — the module starter, the alert-type registry, and the helpers an
// application calls to raise / attend / delete alerts.
//
// altea divergences beyond the entity ones (see data/Alert.ts):
//
//  - **`SystemAlertTypes` is the WHOLE registry.** Signum's SemiSymbolLogic also loads user-created rows;
//    here every alert type is code-declared, so `SymbolLogic.start(sb, AlertTypeSymbol, …)` over the
//    registered keys is the whole story.
//  - **no `PreDeleteSqlSync` hooks.** Signum offers, during a synchronization, to delete the alerts that
//    point at a TypeEntity or an AlertTypeSymbol being removed, via `Administrator.DeleteWhereScript`.
//    altea has no such script builder; a removed type's alerts are left for the app to clean, and the
//    synchronizer's FK checks surface them. Deferred, not refused.
//  - **`UnsafeInsertAlerts` is not ported**: altea has no set-based INSERT-from-query (Signum's UnsafeInsert;
//    altea has executeUpdate / executeDelete but no executeInsert-from-query), so
//    a bulk raise is `createAlert` per row inside one transaction.
//  - **`CreateAlert` does not lift authorization.** Signum wraps the save in
//    `TypeAuthLogic.OverrideTypeAllowed<AlertEntity>(Write)` + `OperationLogic.AllowSave<AlertEntity>()`
//    because an alert is raised BY the system ON BEHALF of a user who may not be allowed to write alerts.
//    altea's counterpart is `ExecutionMode.global`, which is what every other module uses to step outside
//    the current user's rules for a system write.
export namespace AlertLogic {

    /** Signum's `AlertLogic.Started` — an app that never started the module gets nulls, not exceptions. */
    export let started = false;

    /** Signum's `DefaultRecipient` — who a hand-created alert is addressed to when the user picks nobody. */
    export let defaultRecipient: () => Lite<UserEntity> | null = () => null;

    /** Signum's `SystemAlertTypes`: the declared alert types and the text each one stands for. */
    export const systemAlertTypes = new Map<AlertTypeSymbol, AlertTypeOptions>();

    export interface AlertTypeOptions {
        /** Signum's `GetText` — the body of an alert of this type when the row has no `textField`. */
        getText?: () => string;
    }

    /** Signum's `RegisterAlertType`. Call BEFORE start: the symbol table is seeded from these keys. */
    export function registerAlertType(alertType: AlertTypeSymbol, options?: AlertTypeOptions | (() => string)): void {
        if (alertType.key == null || alertType.key === "")
            throw new Error("registerAlertType: the alert type has no key (declare it with `init()`)");
        systemAlertTypes.set(alertType, typeof options === "function" ? { getText: options } : options ?? {});
    }

    /** Signum's `alertType.GetText()`. Keyed by KEY, not identity: a symbol read from the database is a
     *  different instance than the declared singleton (the lesson from the scheduler port). */
    export function getText(alertType: AlertTypeSymbol | null): string | null {
        if (alertType == null)
            return null;
        for (const [declared, options] of systemAlertTypes)
            if (declared.key === alertType.key)
                return options.getText?.() ?? null;
        return null;
    }

    /**
     * Signum's `AlertLogic.Start(sb, registerExpressionsFor)`.
     *
     * `registerExpressionsFor` are the types that get the `Alerts` / `MyActiveAlerts` sub-tokens — per
     * CONCRETE type, because altea keys an extension token on a constructor (see data/Alert.ts).
     */
    export function start(sb: SchemaBuilder, options?: { registerExpressionsFor?: Type<Entity>[] }): void {
        if (sb.alreadyDefined(start))
            return;

        sb.include(AlertEntity)
            .withStateMachine(q(a => a.state), registerAlertOperations)
            .withQuery();

        // LEGACY MODE: Signum's Title / Text are PROPERTIES of the alert (replaced in its logic, as altea
        // computes them here), so a Signum database has a route for each and property rules may point at them.
        if (sb.settings.legacyMode)
            PropertyRouteLogic.extraSyncRoutes.push(ctor => ctor === AlertEntity ? ["Title", "Text"] : []);

        // Signum's `Attended` / `NotAttended` / `Alerted` / `Future` / `CurrentState` are
        // `[AutoExpressionField]` PROPERTIES, so they are ordinary routes there and appear in every token
        // picker for free. altea's entity model has no property getters, so the same five are `@quoted`
        // METHODS — and a method is not a route (see `@legacyPropertyRoute`), so nothing surfaces them
        // until they are registered as EXPRESSIONS. Without this, "alerts that are overdue right now" is
        // only expressible in server code; a user cannot filter or column it.
        //
        // The caption of an expression token is its `niceName` thunk, and the four booleans have exactly
        // the labels Signum gives them in `AlertMessage` (its `AlertEntity.Alerted` and its
        // `AlertMessage.WarnedAlerts` are the same word in every culture it ships). `currentState` takes
        // the ENUM's own name, which is why AlertCurrentState is registered in data/Alert — that is also
        // what types the token as an enum instead of a bare number, so it filters with a dropdown.
        registerStateExpressions();

        // Signum's `sb.Include<AlertTypeSymbol>().WithSave(…).WithDelete(…).WithQuery(…)`. The
        // SemiSymbol base registers neither — a SemiSymbol table is USER-WRITABLE, so whether it has a
        // page and how it is edited is its module's decision (see SymbolLogic.start, which does
        // register the query for a plain Symbol). Missing here, so an alert type could not be created
        // or edited at all, which is half of what a SemiSymbol is for.
        sb.include(AlertTypeSymbol)
            .withSave(AlertTypeOperation.Save)
            .withDelete(AlertTypeOperation.Delete)
            .withQuery();

        SemiSymbolLogic.start(sb, AlertTypeSymbol, () => [...systemAlertTypes.keys()]);

        // Signum's `Retrieved` event: the row carries the text its TYPE stands for, so a client that has no
        // access to the server registry can still render an alert with no `textField` of its own.
        sb.schema.entityEvents(AlertEntity).retrieved.push(a => {
            a.textFromAlertType = getText(a.alertType);
        });

        for (const type of options?.registerExpressionsFor ?? [])
            registerExpressions(type);

        started = true;

        if (sb.webBuilder)
            AlertsServer.start(sb.webBuilder, sb);
    }

    /**
     * Signum's two `QueryLogic.Expressions.Register(new ExtensionInfo(type, alerts, …))` calls. altea cannot
     * key an extension token on `Entity` itself (the token walk follows the concrete prototype chain), so the
     * method is stamped onto the type's prototype and registered per type — the accommodation
     * altea-workflow's `registerMainEntity` already makes.
     */
    /** The five state faces of an alert, as tokens on AlertEntity itself. Keyed as Signum names them. */
    function registerStateExpressions(): void {
        QueryLogic.expressions.register(AlertEntity, q(a => a.attended()),
            AlertMessage.Alerts_Attended);
        QueryLogic.expressions.register(AlertEntity, q(a => a.notAttended()),
            AlertMessage.Alerts_NotAttended);
        QueryLogic.expressions.register(AlertEntity, q(a => a.alerted()),
            AlertMessage.WarnedAlerts);
        QueryLogic.expressions.register(AlertEntity, q(a => a.future()),
            AlertMessage.Alerts_Future);
        QueryLogic.expressions.register(AlertEntity, q(a => a.currentState()),
            { niceName: () => Enum.niceTypeName(AlertCurrentState)! });
    }

    export function registerExpressions<T extends Entity>(type: Type<T>): void {
        QueryLogic.expressions.register(type, q((e: Entity) => e.alerts!()),
            { niceName: () => AlertEntity.nicePluralName() });
        QueryLogic.expressions.register(type, q((e: Entity) => e.myActiveAlerts!()),
            AlertMessage.MyActiveAlerts);
    }

    // ---- Raising alerts ---------------------------------------------------------------------------------

    export interface CreateAlertOptions {
        text?: string | null;
        /** Resolves `{0}` / `{1}` placeholders in `text` (Signum joins them with `\n###\n`). */
        textArguments?: (string | null)[] | null;
        alertDate?: Temporal.PlainDateTime | null;
        createdBy?: Lite<UserEntity> | null;
        title?: string | null;
        recipient?: Lite<UserEntity> | null;
        linkTarget?: Lite<Entity> | null;
        groupTarget?: Lite<Entity> | null;
        avoidSendMail?: boolean;
    }

    /**
     * Signum's `CreateAlert(entity, alertType, …)`. Returns null when the module was never started, so a
     * caller can raise alerts unconditionally (Signum's same contract).
     */
    export async function createAlert(
        target: Entity | Lite<Entity>,
        alertType: AlertTypeSymbol,
        options: CreateAlertOptions = {},
    ): Promise<AlertEntity | null> {
        if (!started)
            return null;

        const lite = (target instanceof Entity ? target.toLite() : target) as Lite<Entity>;
        const toStr = lite.toString();

        // Signum lifts type authorization + the save-operation guard here (see the header); ExecutionMode
        // .global is altea's equivalent: a SYSTEM write, not the current user's.
        return await ExecutionMode.global(async () => {
            const alert = AlertEntity.create({
                alertDate: options.alertDate ?? Clock.now,
                createdBy: options.createdBy ?? UserHolder.currentUserLite() as Lite<UserEntity> | null,
                titleField: options.title ?? null,
                textArguments: options.textArguments?.join("\n###\n") ?? null,
                textField: options.text ?? null,
                target: lite,
                targetToString: toStr == null ? null : toStr.substring(0, 200),
                linkTarget: options.linkTarget ?? null,
                groupTarget: options.groupTarget ?? null,
                alertType,
                recipient: options.recipient ?? null,
                avoidSendMail: options.avoidSendMail ?? false,
                state: AlertState.Saved,
            });
            await alert.save();
            return alert;
        });
    }

    /** Signum's `CreateAlertForceNew` — raise the alert in its OWN transaction, so it survives a rollback
     *  of whatever is going on around it (a failing operation that still wants to leave a notice). */
    export async function createAlertForceNew(
        target: Entity | Lite<Entity>,
        alertType: AlertTypeSymbol,
        options: CreateAlertOptions = {},
    ): Promise<AlertEntity | null> {
        if (!started)
            return null;
        return await Transaction.forceNew(() => createAlert(target, alertType, options));
    }

    // ---- Attending / deleting ---------------------------------------------------------------------------

    /** Signum's `AttendAllAlerts(target, alertType)` — a set-based UPDATE, not one save per row. */
    export async function attendAllAlerts(target: Lite<Entity>, alertType: AlertTypeSymbol): Promise<void> {
        const now = Clock.now;
        const by = UserHolder.currentUserLite() as Lite<UserEntity> | null;
        await ExecutionMode.global(() => table(AlertEntity)
            .filter(q(a => a.target!.is(target) && a.alertType!.is(alertType) && a.state == AlertState.Saved))
            .executeUpdate(q(a => ({ state: AlertState.Attended, attendedDate: now, attendedBy: by }))));
    }

    /** Signum's `AttendAllAlerts(this IQueryable<AlertEntity>)` — the same UPDATE over any set of alerts the
     *  caller has narrowed (an app's "every alert of this case"), under `AuthLogic.Disable()` there. */
    export async function attendAllAlertsOf(alerts: IQuery<AlertEntity>): Promise<void> {
        const now = Clock.now;
        const by = UserHolder.currentUserLite() as Lite<UserEntity> | null;
        await ExecutionMode.global(() => (alerts.filter(q(a => a.state == AlertState.Saved)) as Query<AlertEntity>)
            .executeUpdate(q(a => ({ state: AlertState.Attended, attendedDate: now, attendedBy: by }))));
    }

    /** Signum's `DeleteAllAlerts(target)` — both the alerts ABOUT it and the ones LINKING to it. */
    export async function deleteAllAlerts(target: Lite<Entity>): Promise<void> {
        await ExecutionMode.global(async () => {
            await table(AlertEntity).filter(q(a => a.target!.is(target))).executeDelete();
            await table(AlertEntity).filter(q(a => a.linkTarget!.is(target))).executeDelete();
        });
    }

    /** Signum's `DeleteUnattendedAlerts(target, alertType, recipient?)`. */
    export async function deleteUnattendedAlerts(
        target: Lite<Entity>,
        alertType: AlertTypeSymbol,
        recipient?: Lite<UserEntity> | null,
    ): Promise<void> {
        await ExecutionMode.global(async () => {
            if (recipient == null)
                await table(AlertEntity)
                    .filter(q(a => a.state == AlertState.Saved && a.target!.is(target) && a.alertType!.is(alertType)))
                    .executeDelete();
            else
                await table(AlertEntity)
                    .filter(q(a => a.state == AlertState.Saved && a.target!.is(target) && a.alertType!.is(alertType)
                        && a.recipient!.is(recipient)))
                    .executeDelete();
        });
    }

    // ---- Row-level conditions ---------------------------------------------------------------------------

    /** Signum's `RegisterCreatorTypeCondition` — "the alerts I raised". */
    export function registerCreatorTypeCondition(typeCondition: TypeConditionSymbol): void {
        TypeConditionLogic.registerCompile(typeCondition, AlertEntity,
            q(a => a.createdBy!.is(UserHolder.currentUserLite())));
    }

    /** Signum's `RegisterRecipientTypeCondition` — "the alerts addressed to me". */
    export function registerRecipientTypeCondition(typeCondition: TypeConditionSymbol): void {
        TypeConditionLogic.registerCompile(typeCondition, AlertEntity,
            q(a => a.recipient!.is(UserHolder.currentUserLite())));
    }

    // ---- The operation graph ----------------------------------------------------------------------------

    function registerAlertOperations(sm: FluentStateMachine<AlertEntity, AlertState>): void {
        // Signum's ConstructFrom<Entity> — owned by the SOURCE type, which is every entity: registered
        // for each type the app opts in with `AlertsClient`'s `showAlerts`, and here for `Entity` so the
        // operation exists. See CLAUDE.md on ConstructFrom ownership.
        sm.withConstructFrom(Entity, AlertOperation.CreateAlertFromEntity, {
            toStates: [AlertState.New],
            construct: (source: Entity) => AlertEntity.create({
                alertDate: Clock.now,
                createdBy: UserHolder.currentUserLite() as Lite<UserEntity> | null,
                recipient: defaultRecipient(),
                titleField: null,
                textField: null,
                target: source.toLite(),
                alertType: null,
            }),
        });

        sm.withConstruct(AlertOperation.Create, {
            toStates: [AlertState.New],
            construct: () => AlertEntity.create({
                alertDate: Clock.now,
                createdBy: UserHolder.currentUserLite() as Lite<UserEntity> | null,
                recipient: defaultRecipient(),
                titleField: null,
                textField: null,
                target: null,
                alertType: null,
            }),
        });

        sm.withExecute(AlertOperation.Save, {
            canBeNew: true,
            canBeModified: true,
            fromStates: [AlertState.New, AlertState.Saved],
            toStates: [AlertState.Saved],
            execute: a => { a.state = AlertState.Saved; },
        });

        sm.withExecute(AlertOperation.Attend, {
            fromStates: [AlertState.Saved],
            toStates: [AlertState.Attended],
            execute: a => {
                a.state = AlertState.Attended;
                a.attendedDate = Clock.now;
                a.attendedBy = UserHolder.currentUserLite() as Lite<UserEntity> | null;
            },
        });

        sm.withExecute(AlertOperation.Unattend, {
            fromStates: [AlertState.Attended],
            toStates: [AlertState.Saved],
            execute: a => {
                a.state = AlertState.Saved;
                a.attendedDate = null;
                a.attendedBy = null;
            },
        });

        sm.withExecute(AlertOperation.Delay, {
            fromStates: [AlertState.Saved],
            toStates: [AlertState.Saved],
            // The new alert date arrives as the operation's argument (the client asks for it first).
            execute: (a, args) => { a.alertDate = args[0] as Temporal.PlainDateTime; },
        });
    }
}

export type { FluentInclude };
// The bodies of the two expressions DECLARED in data/Alert (see there). Stamped ONCE on `Entity.prototype`,
// because neither depends on the type — the per-type registration is what decides who offers them.
Entity.prototype.alerts = withQuoted(function (this: Entity): IQuery<AlertEntity> {
    return table(AlertEntity).filter(q(a => a.target!.is(this)));
});

Entity.prototype.myActiveAlerts = withQuoted(function (this: Entity): IQuery<AlertEntity> {
    return table(AlertEntity).filter(q(a =>
        a.target!.is(this)
        && a.recipient!.is(UserHolder.currentUserLite())
        && a.attendedDate == null
        && Temporal.PlainDateTime.compare(a.alertDate!, Clock.now) <= 0));
});
