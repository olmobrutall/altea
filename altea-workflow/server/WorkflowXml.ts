import "@altea/altea/server";
import "@altea/altea/data/globals/arrayExtensions";
import { table } from "@altea/altea/server/table";
import { Operations } from "@altea/altea/server/operationLogic";
import { Synchronizer } from "@altea/altea/server/sync/synchronizer";
import { isGraphModified } from "@altea/altea/data/changes";
import { Enum } from "@altea/altea/data/enum";
import { Temporal, toInt, type int } from "@altea/altea/data/basics";
import { Lite } from "@altea/altea/data/lite";
import type { Entity } from "@altea/altea/data/entity";
import { TypeEntity } from "@altea/altea/data/typeEntity";
import { UserAssetsImporter } from "@altea/altea-user-assets/server/UserAssetsImportExport";
import type { IFromXmlContext, IToXmlContext } from "@altea/altea-user-assets/server/UserAssetsImportExport";
import {
    str, bool, num, list, arr, first, A, evalToXml, evalFromXml, scriptsToXml, scriptsFromXml, hasScripts,
    type TwoLanguageScript,
} from "@altea/altea-user-assets/server/XmlUtils";
import {
    WorkflowEntity, WorkflowEntity_MainEntityStrategy, WorkflowMainEntityStrategy, WorkflowOperation,
    WorkflowXmlEmbedded, type IWorkflowNodeEntity, type IWorkflowObjectEntity,
} from "../data/Workflow";
import {
    BootstrapStyle, ButtonOptionEmbedded, ConnectionType, SubWorkflowEmbedded, TimeSpanEmbedded,
    ViewNamePropEmbedded, WorkflowActivityEntity, WorkflowActivityEntity_DecisionOption,
    WorkflowActivityEntity_ViewNameProp, WorkflowActivityOperation, WorkflowActivityType,
    WorkflowConnectionEntity, WorkflowConnectionOperation, WorkflowEventEntity, WorkflowEventOperation,
    WorkflowEventType, WorkflowGatewayDirection, WorkflowGatewayEntity, WorkflowGatewayOperation,
    WorkflowGatewayType, WorkflowLaneEntity, WorkflowLaneEntity_Actor, WorkflowLaneOperation,
    WorkflowPoolEntity, WorkflowPoolOperation, WorkflowScriptPartEmbedded, WorkflowTimerEmbedded,
    SubEntitiesEval, WorkflowLaneActorsEval,
} from "../data/WorkflowNodes";
import { WorkflowConditionEntity, WorkflowConditionEval, WorkflowConditionOperation } from "../data/WorkflowCondition";
import { WorkflowActionEntity, WorkflowActionEval, WorkflowActionOperation } from "../data/WorkflowAction";
import { WorkflowTimerConditionEntity, WorkflowTimerConditionEval, WorkflowTimerConditionOperation } from "../data/WorkflowTimerCondition";
import {
    WorkflowScriptEntity, WorkflowScriptOperation, WorkflowScriptRetryStrategyEntity,
    WorkflowScriptRetryStrategyOperation,
    WorkflowScriptEval,
} from "../data/WorkflowScript";
import {
    TriggeredOn, WorkflowEventTaskActionEval, WorkflowEventTaskConditionEval, WorkflowEventTaskModel,
} from "../data/WorkflowEventTask";
import { CaseQueries } from "./CaseQueries";
import { applyWorkflowEventTaskModel, getWorkflowEventTaskModel } from "./WorkflowBuilder";
import { CaseActivityLogic } from "./CaseActivityLogic";

// Port of Signum.Workflow's ImportExport/WorkflowImportExport.cs plus the five small `ToXml`/`FromXml` pairs
// that Signum puts on WorkflowCondition / WorkflowAction / WorkflowTimerCondition / WorkflowScript /
// WorkflowScriptRetryStrategy. altea keeps XML off the isomorphic entities, so every one of them registers a
// (de)serializer with UserAssetsImporter — the shape @altea/altea-user-queries established.
//
// The element / attribute names are Signum's, so a workflow exported by a Signum app imports here (and back).
//
// Every EVAL is two-language (see @altea/altea-eval's Eval.ts): Signum's element keeps the C#
// (`<Eval><Script>`, `<ActorsEval>`, `<SubEntitiesEval>`, the event task's `<Condition>` / `<Action>`) and the
// TypeScript is a sibling with `TS` appended (`<ScriptTS>`, `<ActorsEvalTS>` …) — the helpers are
// altea-user-assets' `evalToXml` / `evalFromXml`. A missing element keeps what the entity has.
//
// One exception, from a documented module divergence:
//
//  - a REPLACEMENT cannot be negotiated. Signum's import runs a PREVIEW pass, and when it finds an activity
//    that would be deleted while it still has case activities, it hands the user a WorkflowReplacementModel
//    through `ctx.CustomResolutionModel` and asks where those cases should move. altea's user-asset import
//    engine has no custom-resolution channel (it decides New / Different / Identical only), so such an import
//    THROWS with the offending activities named. The designer's own save path (which does have the
//    replacement dialog — see WorkflowLogic.previewChanges) is unaffected.

// ---- The five simple assets ----------------------------------------------------------------------------
//
// Signum puts a ToXml / FromXml pair on each of these entities; the four NAMED evaluator assets share the
// same three fields (name + mainEntityType + the eval), so each registration is a few lines over a shared
// pair of helpers.

export function registerWorkflowXml(): void {

    UserAssetsImporter.register<WorkflowConditionEntity>({
        elementName: "WorkflowCondition",
        create: () => WorkflowConditionEntity.create({}),
        load: async guid => (await table(WorkflowConditionEntity).filter(q(a => a.id == guid)).toArray())[0],
        save: async e => { await Operations.execute(e, WorkflowConditionOperation.Save); },
        toXml: e => evaluatorToXml(e.name, e.mainEntityType, e.eval),
        fromXml: (e, xml, ctx) => {
            evaluatorFromXml(e, xml, ctx);
            e.eval = evalFromXml(evalElement(xml), "Script", e.eval, () => WorkflowConditionEval.create({}));
        },
    });

    UserAssetsImporter.register<WorkflowActionEntity>({
        elementName: "WorkflowAction",
        create: () => WorkflowActionEntity.create({}),
        load: async guid => (await table(WorkflowActionEntity).filter(q(a => a.id == guid)).toArray())[0],
        save: async e => { await Operations.execute(e, WorkflowActionOperation.Save); },
        toXml: e => evaluatorToXml(e.name, e.mainEntityType, e.eval),
        fromXml: (e, xml, ctx) => {
            evaluatorFromXml(e, xml, ctx);
            e.eval = evalFromXml(evalElement(xml), "Script", e.eval, () => WorkflowActionEval.create({}));
        },
    });

    UserAssetsImporter.register<WorkflowTimerConditionEntity>({
        elementName: "WorkflowTimerCondition",
        create: () => WorkflowTimerConditionEntity.create({}),
        load: async guid => (await table(WorkflowTimerConditionEntity).filter(q(a => a.id == guid)).toArray())[0],
        save: async e => { await Operations.execute(e, WorkflowTimerConditionOperation.Save); },
        toXml: e => evaluatorToXml(e.name, e.mainEntityType, e.eval),
        fromXml: (e, xml, ctx) => {
            evaluatorFromXml(e, xml, ctx);
            e.eval = evalFromXml(evalElement(xml), "Script", e.eval, () => WorkflowTimerConditionEval.create({}));
        },
    });

    UserAssetsImporter.register<WorkflowScriptEntity>({
        elementName: "WorkflowScript",
        create: () => WorkflowScriptEntity.create({}),
        load: async guid => (await table(WorkflowScriptEntity).filter(q(a => a.id == guid)).toArray())[0],
        save: async e => { await Operations.execute(e, WorkflowScriptOperation.Save); },
        toXml: e => {
            const x = evaluatorToXml(e.name, e.mainEntityType, e.eval);
            scriptsToXml(x["Eval"] as Record<string, unknown>, "CustomTypes", e.eval.customTypesCS, e.eval.customTypesTS);
            return x;
        },
        fromXml: (e, xml, ctx) => {
            evaluatorFromXml(e, xml, ctx);
            const ex = evalElement(xml);
            const ev = e.eval = evalFromXml(ex, "Script", e.eval, () => WorkflowScriptEval.create({}));
            scriptsFromXml(ex, "CustomTypes", cs => ev.customTypesCS = cs, ts => ev.customTypesTS = ts);
        },
    });

    UserAssetsImporter.register<WorkflowScriptRetryStrategyEntity>({
        elementName: "WorkflowScriptRetryStrategy",
        create: () => WorkflowScriptRetryStrategyEntity.create({}),
        load: async guid => (await table(WorkflowScriptRetryStrategyEntity).filter(q(a => a.id == guid)).toArray())[0],
        save: async e => { await Operations.execute(e, WorkflowScriptRetryStrategyOperation.Save); },
        toXml: e => ({ [A + "Rule"]: e.rule }),
        fromXml: (e, xml) => { e.rule = str(xml[A + "Rule"])!; },
    });

    registerWorkflowAsset();
}

function evaluatorToXml(name: string, mainEntityType: TypeEntity, ev: TwoLanguageScript): Record<string, unknown> {
    // `<Eval><Script><![CDATA[…C#…]]></Script><ScriptTS><![CDATA[…]]></ScriptTS></Eval>`.
    const evalXml: Record<string, unknown> = {};
    evalToXml(evalXml, "Script", ev);
    return {
        [A + "Name"]: name,
        [A + "MainEntityType"]: mainEntityType.cleanName,
        Eval: evalXml,
    };
}

/** The `<Eval>` element (an empty record when the file has none — every script then keeps its value). */
function evalElement(xml: Record<string, unknown>): Record<string, unknown> {
    return first(xml["Eval"]) ?? {};
}

function evaluatorFromXml(entity: { name: string; mainEntityType: TypeEntity },
    xml: Record<string, unknown>, ctx: IFromXmlContext): void {
    entity.name = str(xml[A + "Name"])!;
    // `ctx.getType` answers a Lite; the field is the full row, so it is retrieved through the lite's own
    // entity (the importer fills it fat for exactly this).
    const lite = ctx.getType(str(xml[A + "MainEntityType"])!);
    entity.mainEntityType = lite.entityOrNull ?? (lite as { entity: TypeEntity }).entity;
}


// ---- The workflow asset -------------------------------------------------------------------------------

function registerWorkflowAsset(): void {
    UserAssetsImporter.register<WorkflowEntity>({
        elementName: "Workflow",
        create: () => WorkflowEntity.create({}),
        load: async guid => (await table(WorkflowEntity).filter(q(a => a.id == guid)).toArray())[0],
        save: async w => { await Operations.execute(w, WorkflowOperation.Save); },
        toXml: workflowToXml,
        fromXml: workflowFromXml,
    });
}

async function workflowToXml(workflow: WorkflowEntity, ctx: IToXmlContext): Promise<Record<string, unknown>> {
    const pools = await CaseQueries.workflowPools(workflow).toArray();
    const lanes = (await Promise.all(pools.map(p => CaseQueries.poolLanes(p).toArray()))).flat();
    const activities = await CaseQueries.workflowActivities(workflow).toArray();
    const events = await CaseQueries.workflowEvents(workflow).toArray();
    const gateways = await CaseQueries.workflowGateways(workflow).toArray();
    const connections = await CaseQueries.workflowConnections(workflow).toArray();

    // The boundary-timer list is not persisted (see data/WorkflowNodes.ts) — fill it for `BoundaryOf`.
    const activityByKey = new Map(activities.map(a => [a.toLite().key(), a]));

    const o: Record<string, unknown> = {};
    o[A + "Name"] = workflow.name;
    o[A + "MainEntityType"] = workflow.mainEntityType.cleanName;
    o[A + "MainEntityStrategies"] = workflow.mainEntityStrategies
        .map(s => Enum.toName(WorkflowMainEntityStrategy, s.strategy)).join(",");
    if (workflow.expirationDate != null)
        o[A + "ExpirationDate"] = workflow.expirationDate.toString();

    o["Pool"] = pools.map(p => withXmlMixins(p, ctx, {
        [A + "BpmnElementId"]: p.bpmnElementId,
        [A + "Name"]: p.name,
        "DiagramXml": { "#text": p.xml.diagramXml },
    }));

    o["Lane"] = await Promise.all(lanes.map(async la => {
        const x: Record<string, unknown> = {
            [A + "BpmnElementId"]: la.bpmnElementId,
            [A + "Name"]: la.name,
            [A + "Pool"]: la.pool.bpmnElementId,
        };
        if (la.actors.length > 0)
            x["Actors"] = { Actor: la.actors.map(a => ({ "#text": a.actor.key() })) };
        if (la.actorsEval != null)
            evalToXml(x, "ActorsEval", la.actorsEval);
        if (la.useActorEvalForStart)
            x["UseActorEvalForStart"] = true;
        if (la.combineActorAndActorEvalWhenContinuing)
            x["CombineActorAndActorEvalWhenContinuing"] = true;
        x["DiagramXml"] = { "#text": la.xml.diagramXml };
        return withXmlMixins(la, ctx, x);
    }));

    o["Activity"] = await Promise.all(activities.map(async a => {
        const x: Record<string, unknown> = {
            [A + "BpmnElementId"]: a.bpmnElementId,
            [A + "Lane"]: a.lane.bpmnElementId,
            [A + "Name"]: a.name,
            [A + "Type"]: Enum.toName(WorkflowActivityType, a.type),
        };
        if (a.requiresOpen) x[A + "RequiresOpen"] = true;
        if (a.estimatedDuration != null) x[A + "EstimatedDuration"] = a.estimatedDuration;
        if ((a.viewName ?? "") !== "") x[A + "ViewName"] = a.viewName;
        if ((a.comments ?? "") !== "") x["Comments"] = a.comments;
        if (a.viewNameProps.length > 0)
            x["ViewNameProps"] = {
                ViewNameProp: a.viewNameProps.map(p => ({
                    [A + "Name"]: p.prop.name,
                    "#text": p.prop.expression ?? "",
                })),
            };
        if (a.decisionOptions.length > 0)
            x["DecisionOptions"] = { DecisionOption: a.decisionOptions.map(d => buttonOptionXml(d.option)) };
        if (a.customNextButton != null)
            x["CustomNextButton"] = buttonOptionXml(a.customNextButton);
        if ((a.userHelp ?? "") !== "")
            x["UserHelp"] = { "#text": a.userHelp };
        if (a.subWorkflow != null) {
            const sub: Record<string, unknown> = {
                [A + "Workflow"]: a.subWorkflow.workflow.is(workflow)
                    ? String(workflow.id)
                    : ctx.include(a.subWorkflow.workflow),
            };
            evalToXml(sub, "SubEntitiesEval", a.subWorkflow.subEntitiesEval);
            x["SubWorkflow"] = sub;
        }
        if (a.script != null) {
            const script = await ctx.retrieveLite(a.script.script);
            const s: Record<string, unknown> = { [A + "Script"]: ctx.include(script) };
            if (a.script.retryStrategy != null)
                s[A + "RetryStrategy"] = ctx.include(a.script.retryStrategy);
            x["Script"] = s;
        }
        x["DiagramXml"] = { "#text": a.xml.diagramXml };
        return withXmlMixins(a, ctx, x);
    }));

    o["Gateway"] = gateways.map(g => {
        const x: Record<string, unknown> = { [A + "BpmnElementId"]: g.bpmnElementId };
        if ((g.name ?? "") !== "") x[A + "Name"] = g.name;
        x[A + "Lane"] = g.lane.bpmnElementId;
        x[A + "Type"] = Enum.toName(WorkflowGatewayType, g.type);
        x[A + "Direction"] = Enum.toName(WorkflowGatewayDirection, g.direction);
        x["DiagramXml"] = { "#text": g.xml.diagramXml };
        return withXmlMixins(g, ctx, x);
    });

    o["Event"] = await Promise.all(events.map(async e => {
        const x: Record<string, unknown> = { [A + "BpmnElementId"]: e.bpmnElementId };
        if ((e.name ?? "") !== "") x[A + "Name"] = e.name;
        x[A + "Lane"] = e.lane.bpmnElementId;
        x[A + "Type"] = Enum.toName(WorkflowEventType, e.type);
        if ((e.decisionOptionName ?? "") !== "") x[A + "DecisionOptionName"] = e.decisionOptionName;
        if (e.timer != null) {
            const t: Record<string, unknown> = {};
            if (e.timer.duration != null) t["Duration"] = timeSpanXml(e.timer.duration);
            if (e.timer.condition != null)
                t[A + "Condition"] = ctx.include(await ctx.retrieveLite(e.timer.condition));
            if (e.timer.avoidExecuteConditionByTimer) t["AvoidExecuteConditionByTimer"] = true;
            x["Timer"] = t;
        }
        if (e.boundaryOf != null)
            x[A + "BoundaryOf"] = activityByKey.get(e.boundaryOf.key())!.bpmnElementId;
        x["DiagramXml"] = { "#text": e.xml.diagramXml };

        const task = await getWorkflowEventTaskModel(e);
        if (task != null) {
            const m: Record<string, unknown> = {
                [A + "Suspended"]: task.suspended,
                [A + "TriggeredOn"]: Enum.toName(TriggeredOn, task.triggeredOn),
            };
            if (task.rule != null)
                m[A + "Rule"] = ctx.include(task.rule as never);
            if (task.condition != null)
                evalToXml(m, "Condition", task.condition);
            if (task.action != null)
                evalToXml(m, "Action", task.action);
            x["WorkflowEventTaskModel"] = m;
        }
        return withXmlMixins(e, ctx, x);
    }));

    o["Connection"] = connections.map(c => {
        const x: Record<string, unknown> = { [A + "BpmnElementId"]: c.bpmnElementId };
        if ((c.name ?? "") !== "") x[A + "Name"] = c.name;
        x[A + "Type"] = Enum.toName(ConnectionType, c.type);
        x[A + "From"] = c.from.bpmnElementId;
        x[A + "To"] = c.to.bpmnElementId;
        if (c.decisionOptionName != null) x[A + "CustomDecisionName"] = c.decisionOptionName;
        if (c.condition != null) x[A + "Condition"] = ctx.include(c.condition.entityOrNull ?? c.condition as never);
        if (c.action != null) x[A + "Action"] = ctx.include(c.action.entityOrNull ?? c.action as never);
        if (c.order != null) x[A + "Order"] = c.order;
        x["DiagramXml"] = { "#text": c.xml.diagramXml };
        return withXmlMixins(c, ctx, x);
    });

    return o;
}

function withXmlMixins(entity: IWorkflowObjectEntity, ctx: IToXmlContext, element: Record<string, unknown>): Record<string, unknown> {
    UserAssetsImporter.toXmlMixins(entity, element, ctx);
    return element;
}

export function buttonOptionXml(b: ButtonOptionEmbedded): Record<string, unknown> {
    return {
        [A + "Name"]: b.name,
        [A + "Style"]: Enum.toName(BootstrapStyle, b.style),
        [A + "WithConfirmation"]: b.withConfirmation,
    };
}

function timeSpanXml(t: TimeSpanEmbedded): Record<string, unknown> {
    return {
        [A + "Days"]: t.days,
        [A + "Hours"]: t.hours,
        [A + "Minutes"]: t.minutes,
        [A + "Seconds"]: t.seconds,
    };
}

// ---- Import -------------------------------------------------------------------------------------------

export async function workflowFromXml(workflow: WorkflowEntity, xml: Record<string, unknown>, ctx: IFromXmlContext): Promise<void> {
    setWorkflow(workflow, xml, ctx);

    const preview = ctx.isPreview;

    if (preview && workflow.isNew) {
        // A new workflow is New already, and it has no nodes in the database to compare against. Its lane
        // ACTORS are still parsed, as Signum's preview parses them: that ParseLite is what turns an actor missing
        // from this database into a lite conflict, which the import then resolves instead of inserting a dangling id.
        for (const laneXml of byBpmnId(xml["Lane"]).values())
            parseLaneActors(laneXml, ctx);
        return;
    }

    // Signum's SaveOrMark / DeleteOrMark: the PREVIEW walks every node exactly as the import does, but only
    // records that something would be written (`HasChanges`) instead of writing it. Without that walk a change
    // confined to the nodes — a lane's ActorsEvalTS, an activity's view — left the workflow itself unmodified,
    // so the preview called it Identical and the import skipped it.
    let hasChanges = false;
    const saveOrMark = async <T extends Entity>(e: T, save: (e: T) => Promise<unknown>): Promise<void> => {
        if (!isGraphModified(e))
            return;
        if (preview)
            hasChanges = true;
        else
            await save(e);
    };
    const deleteOrMark = async (remove: () => Promise<unknown>): Promise<void> => {
        if (preview)
            hasChanges = true;
        else
            await remove();
    };

    if (!preview) {
        // This importer saves its nodes as it goes, so every asset they point at must be in the database first:
        // Signum's ImporterContext.GetEntity fills and saves a referenced asset the moment it is asked for.
        await ctx.ensureSaved?.(referencedAssets(workflow, xml));

        if (workflow.isNew)
            await workflow.save();
    }

    // The existing graph, keyed by bpmn element id.
    const pools = new Map((await CaseQueries.workflowPools(workflow).toArray()).map(a => [a.bpmnElementId, a]));
    const lanes = new Map((await Promise.all([...pools.values()].map(p => CaseQueries.poolLanes(p).toArray())))
        .flat().map(a => [a.bpmnElementId, a]));
    const activities = new Map((await CaseQueries.workflowActivities(workflow).toArray()).map(a => [a.bpmnElementId, a]));
    const events = new Map((await CaseQueries.workflowEvents(workflow).toArray()).map(a => [a.bpmnElementId, a]));
    const gateways = new Map((await CaseQueries.workflowGateways(workflow).toArray()).map(a => [a.bpmnElementId, a]));
    const connections = new Map((await CaseQueries.workflowConnections(workflow).toArray()).map(a => [a.bpmnElementId, a]));

    // Six nested `sync(...)` scopes, so every CREATE happens outermost-first and every DELETE
    // innermost-first. altea does the same with two explicit passes per level, in the same order.
    const poolXmls = byBpmnId(xml["Pool"]);
    const laneXmls = byBpmnId(xml["Lane"]);
    const activityXmls = byBpmnId(xml["Activity"]);
    const eventXmls = byBpmnId(xml["Event"]);
    const gatewayXmls = byBpmnId(xml["Gateway"]);
    const connectionXmls = byBpmnId(xml["Connection"]);

    // ---- create / update, top down ----
    await Synchronizer.synchronizeAsync(poolXmls, pools,
        async (id, x) => {
            const p = WorkflowPoolEntity.create({ bpmnElementId: id, workflow, xml: WorkflowXmlEmbedded.create({}) });
            setPool(p, x, ctx);
            await saveOrMark(p, e => Operations.execute(e, WorkflowPoolOperation.Save));
            pools.set(id, p);
        }, undefined,
        async (_id, x, p) => {
            setPool(p, x, ctx);
            await saveOrMark(p, e => Operations.execute(e, WorkflowPoolOperation.Save));
        });

    await Synchronizer.synchronizeAsync(laneXmls, lanes,
        async (id, x) => {
            const l = WorkflowLaneEntity.create({ bpmnElementId: id, xml: WorkflowXmlEmbedded.create({}) });
            setLane(l, x, pools, ctx);
            await saveOrMark(l, e => Operations.execute(e, WorkflowLaneOperation.Save));
            lanes.set(id, l);
        }, undefined,
        async (_id, x, l) => {
            setLane(l, x, pools, ctx);
            await saveOrMark(l, e => Operations.execute(e, WorkflowLaneOperation.Save));
        });

    await Synchronizer.synchronizeAsync(activityXmls, activities,
        async (id, x) => {
            const a = WorkflowActivityEntity.create({ bpmnElementId: id, xml: WorkflowXmlEmbedded.create({}) });
            await setActivity(a, x, lanes, workflow, ctx);
            await saveOrMark(a, e => Operations.execute(e, WorkflowActivityOperation.Save));
            activities.set(id, a);
        }, undefined,
        async (_id, x, a) => {
            await setActivity(a, x, lanes, workflow, ctx);
            await saveOrMark(a, e => Operations.execute(e, WorkflowActivityOperation.Save));
        });

    await Synchronizer.synchronizeAsync(eventXmls, events,
        async (id, x) => {
            const e = WorkflowEventEntity.create({ bpmnElementId: id, xml: WorkflowXmlEmbedded.create({}) });
            setEvent(e, x, lanes, activities, ctx);
            await saveOrMark(e, ev => Operations.execute(ev, WorkflowEventOperation.Save));
            events.set(id, e);
            // Signum's afterSaveOperation: it runs only where the event was SAVED, never in a preview.
            if (!preview)
                await applyEventTaskModel(e, x, ctx);
        }, undefined,
        async (_id, x, e) => {
            setEvent(e, x, lanes, activities, ctx);
            await saveOrMark(e, ev => Operations.execute(ev, WorkflowEventOperation.Save));
            if (!preview)
                await applyEventTaskModel(e, x, ctx);
        });

    await Synchronizer.synchronizeAsync(gatewayXmls, gateways,
        async (id, x) => {
            const g = WorkflowGatewayEntity.create({ bpmnElementId: id, xml: WorkflowXmlEmbedded.create({}) });
            setGateway(g, x, lanes, ctx);
            await saveOrMark(g, e => Operations.execute(e, WorkflowGatewayOperation.Save));
            gateways.set(id, g);
        }, undefined,
        async (_id, x, g) => {
            setGateway(g, x, lanes, ctx);
            await saveOrMark(g, e => Operations.execute(e, WorkflowGatewayOperation.Save));
        });

    const nodeOf = (bpmnElementId: string): IWorkflowNodeEntity => {
        const n = activities.get(bpmnElementId) ?? events.get(bpmnElementId) ?? gateways.get(bpmnElementId);
        if (n == null)
            throw new Error("No workflow node found with BpmnElementId: " + bpmnElementId);
        return n;
    };

    await Synchronizer.synchronizeAsync(connectionXmls, connections,
        async (id, x) => {
            const c = WorkflowConnectionEntity.create({
                bpmnElementId: id, type: ConnectionType.Normal, xml: WorkflowXmlEmbedded.create({}),
            });
            setConnection(c, x, nodeOf, ctx);
            await saveOrMark(c, e => Operations.execute(e, WorkflowConnectionOperation.Save));
            connections.set(id, c);
        }, undefined,
        async (_id, x, c) => {
            setConnection(c, x, nodeOf, ctx);
            await saveOrMark(c, e => Operations.execute(e, WorkflowConnectionOperation.Save));
        });

    // ---- delete, bottom up ----
    await Synchronizer.synchronizeAsync(connectionXmls, connections, undefined,
        async (id, c) => { connections.delete(id); await deleteOrMark(() => Operations.delete(c, WorkflowConnectionOperation.Delete)); },
        undefined);

    await Synchronizer.synchronizeAsync(gatewayXmls, gateways, undefined,
        async (id, g) => { gateways.delete(id); await deleteOrMark(() => Operations.delete(g, WorkflowGatewayOperation.Delete)); },
        undefined);

    await Synchronizer.synchronizeAsync(eventXmls, events, undefined,
        async (id, e) => {
            events.delete(id);
            await deleteOrMark(async () => {
                await assertNoCaseActivities(e);
                await Operations.delete(e, WorkflowEventOperation.Delete);
            });
        }, undefined);

    await Synchronizer.synchronizeAsync(activityXmls, activities, undefined,
        async (id, a) => {
            activities.delete(id);
            await deleteOrMark(async () => {
                await assertNoCaseActivities(a);
                await Operations.delete(a, WorkflowActivityOperation.Delete);
            });
        }, undefined);

    await Synchronizer.synchronizeAsync(laneXmls, lanes, undefined,
        async (id, l) => { lanes.delete(id); await deleteOrMark(() => Operations.delete(l, WorkflowLaneOperation.Delete)); },
        undefined);

    await Synchronizer.synchronizeAsync(poolXmls, pools, undefined,
        async (id, p) => { pools.delete(id); await deleteOrMark(() => Operations.delete(p, WorkflowPoolOperation.Delete)); },
        undefined);

    if (preview) {
        // Signum's Workflow.FromXml: a preview with HasChanges is a Different workflow. The preview decides
        // Different by the workflow's own graph, so mark it modified — the `true` snapshot sentinel. The
        // instance is the preview's own, discarded with it.
        if (hasChanges)
            workflow._snapshot = true;
        return;
    }

    // The import finishes with the workflow's own Save operation when anything changed; the importer
    // calls the registered save for us, so this only refreshes the redundant full-diagram copy.
    await Operations.execute(workflow, WorkflowOperation.Save);
}

/** altea divergence (see the header): an import cannot negotiate a replacement, so it refuses instead. */
async function assertNoCaseActivities(node: IWorkflowNodeEntity): Promise<void> {
    if (await CaseActivityLogic.hasCaseActivities(node))
        throw new Error(`Importing this workflow would delete '${node}', which still has case activities. `
            + `altea's user-asset import has no channel to ask where they should move (Signum uses a `
            + `WorkflowReplacementModel), so the import is refused. Move or finish those cases first, or `
            + `apply the change through the workflow designer, which does offer the replacement dialog.`);
}

export function setWorkflow(workflow: WorkflowEntity, xml: Record<string, unknown>, ctx: IFromXmlContext): void {
    workflow.name = str(xml[A + "Name"])!;
    const mainEntityTypeLite = ctx.getType(str(xml[A + "MainEntityType"])!);
    workflow.mainEntityType = mainEntityTypeLite.entityOrNull
        ?? (mainEntityTypeLite as { entity: TypeEntity }).entity;

    const strategies = (str(xml[A + "MainEntityStrategies"]) ?? "").split(",").map(s => s.trim()).filter(s => s !== "");
    workflow.mainEntityStrategies = keepEqualRows(workflow.mainEntityStrategies, strategies.map(s => WorkflowEntity_MainEntityStrategy.create({
        strategy: Enum.toValue(WorkflowMainEntityStrategy, s as never) as WorkflowMainEntityStrategy,
    })), r => String(r.strategy));

    workflow.expirationDate = expirationDateFromXml(xml);
}

export function setPool(p: WorkflowPoolEntity, x: Record<string, unknown>, ctx: IFromXmlContext): void {
    p.name = str(x[A + "Name"])!;
    setDiagramXmlAndMixins(p, x, ctx);
}

export function setLane(l: WorkflowLaneEntity, x: Record<string, unknown>, pools: Map<string, WorkflowPoolEntity>,
    ctx: IFromXmlContext): void {
    l.name = str(x[A + "Name"])!;
    l.pool = mapGet(pools, str(x[A + "Pool"])!, "Pool");

    l.actors = keepEqualRows(l.actors, parseLaneActors(x, ctx).map(lite => WorkflowLaneEntity_Actor.create({ actor: lite })),
        r => r.actor.key());

    l.actorsEval = !hasScripts(x, "ActorsEval") ? null
        : evalFromXml(x, "ActorsEval", l.actorsEval, () => WorkflowLaneActorsEval.create({}));
    l.useActorEvalForStart = bool(text(x["UseActorEvalForStart"]));
    l.combineActorAndActorEvalWhenContinuing = bool(text(x["CombineActorAndActorEvalWhenContinuing"]));
    setDiagramXmlAndMixins(l, x, ctx);
}

export async function setActivity(a: WorkflowActivityEntity, x: Record<string, unknown>,
    lanes: Map<string, WorkflowLaneEntity>, workflow: WorkflowEntity, ctx: IFromXmlContext): Promise<void> {
    a.lane = mapGet(lanes, str(x[A + "Lane"])!, "Lane");
    a.name = str(x[A + "Name"])!;
    a.type = Enum.toValue(WorkflowActivityType, str(x[A + "Type"])! as never) as WorkflowActivityType;
    a.comments = text(x["Comments"]) ?? null;
    a.requiresOpen = bool(x[A + "RequiresOpen"]);
    a.estimatedDuration = num(x[A + "EstimatedDuration"]) ?? null;
    a.viewName = str(x[A + "ViewName"]) ?? null;

    a.viewNameProps = keepEqualRows(a.viewNameProps, arr(x["ViewNameProps"], "ViewNameProp").map(p =>
        WorkflowActivityEntity_ViewNameProp.create({
            prop: ViewNamePropEmbedded.create({ name: str(p[A + "Name"])!, expression: str(p["#text"]) ?? null }),
        })), r => JSON.stringify([r.prop.name, r.prop.expression]));

    a.decisionOptions = keepEqualRows(a.decisionOptions, arr(x["DecisionOptions"], "DecisionOption").map(d =>
        WorkflowActivityEntity_DecisionOption.create({ option: buttonOptionFromXml(d) })),
        r => JSON.stringify([r.option.name, r.option.style, r.option.withConfirmation]));

    const nextButton = first(x["CustomNextButton"]);
    a.customNextButton = nextButton == null ? null : buttonOptionFromXml(nextButton);

    a.userHelp = text(x["UserHelp"]) ?? null;

    const sub = first(x["SubWorkflow"]);
    a.subWorkflow = sub == null ? null : SubWorkflowEmbedded.create({
        workflow: String(workflow.id) === str(sub[A + "Workflow"])
            ? workflow
            : ctx.getEntity(str(sub[A + "Workflow"])!) as WorkflowEntity,
        subEntitiesEval: evalFromXml(sub, "SubEntitiesEval", a.subWorkflow?.subEntitiesEval,
            () => SubEntitiesEval.create({})),
    });

    const script = first(x["Script"]);
    a.script = script == null ? null : WorkflowScriptPartEmbedded.create({
        script: (ctx.getEntity(str(script[A + "Script"])!) as unknown as WorkflowScriptEntity).toLite(),
        retryStrategy: script[A + "RetryStrategy"] == null ? null
            : ctx.getEntity(str(script[A + "RetryStrategy"])!) as WorkflowScriptRetryStrategyEntity,
    });

    setDiagramXmlAndMixins(a, x, ctx);
}

export function setEvent(e: WorkflowEventEntity, x: Record<string, unknown>, lanes: Map<string, WorkflowLaneEntity>,
    activities: Map<string, WorkflowActivityEntity>, ctx: IFromXmlContext): void {
    e.name = str(x[A + "Name"]) ?? null;
    e.lane = mapGet(lanes, str(x[A + "Lane"])!, "Lane");
    e.type = Enum.toValue(WorkflowEventType, str(x[A + "Type"])! as never) as WorkflowEventType;
    e.decisionOptionName = str(x[A + "DecisionOptionName"]) ?? null;

    const timer = first(x["Timer"]);
    const duration = first(timer?.["Duration"]);
    e.timer = timer == null ? null : WorkflowTimerEmbedded.create({
        duration: duration == null ? null : timeSpanFromXml(duration),
        condition: timer[A + "Condition"] == null ? null
            : (ctx.getEntity(str(timer[A + "Condition"])!) as WorkflowTimerConditionEntity).toLite(),
        // Signum writes it as an element but reads it as an attribute; accept both.
        avoidExecuteConditionByTimer: bool(text(timer["AvoidExecuteConditionByTimer"])
            ?? timer[A + "AvoidExecuteConditionByTimer"]),
    });

    e.boundaryOf = x[A + "BoundaryOf"] == null ? null
        : mapGet(activities, str(x[A + "BoundaryOf"])!, "Activity").toLite();

    setDiagramXmlAndMixins(e, x, ctx);
}

export function setGateway(g: WorkflowGatewayEntity, x: Record<string, unknown>, lanes: Map<string, WorkflowLaneEntity>,
    ctx: IFromXmlContext): void {
    g.name = str(x[A + "Name"]) ?? null;
    g.lane = mapGet(lanes, str(x[A + "Lane"])!, "Lane");
    g.type = Enum.toValue(WorkflowGatewayType, str(x[A + "Type"])! as never) as WorkflowGatewayType;
    g.direction = Enum.toValue(WorkflowGatewayDirection, str(x[A + "Direction"])! as never) as WorkflowGatewayDirection;
    setDiagramXmlAndMixins(g, x, ctx);
}

export function setConnection(c: WorkflowConnectionEntity, x: Record<string, unknown>,
    nodeOf: (id: string) => IWorkflowNodeEntity, ctx: IFromXmlContext): void {
    c.name = str(x[A + "Name"]) ?? null;
    c.decisionOptionName = str(x[A + "CustomDecisionName"]) ?? null;
    c.type = Enum.toValue(ConnectionType, str(x[A + "Type"])! as never) as ConnectionType;
    c.from = nodeOf(str(x[A + "From"])!);
    c.to = nodeOf(str(x[A + "To"])!);
    c.condition = x[A + "Condition"] == null ? null
        : (ctx.getEntity(str(x[A + "Condition"])!) as WorkflowConditionEntity).toLite();
    c.action = x[A + "Action"] == null ? null
        : (ctx.getEntity(str(x[A + "Action"])!) as WorkflowActionEntity).toLite();
    const order = num(x[A + "Order"]);
    c.order = order == null ? null : toInt(order);
    setDiagramXmlAndMixins(c, x, ctx);
}

async function applyEventTaskModel(e: WorkflowEventEntity, x: Record<string, unknown>, ctx: IFromXmlContext): Promise<void> {
    const m = first(x["WorkflowEventTaskModel"]);
    if (m == null)
        return;

    // The model is built fresh, so "keep what the entity has" means: what the event's task has now.
    const current = await getWorkflowEventTaskModel(e);
    const model = WorkflowEventTaskModel.create({
        suspended: bool(m[A + "Suspended"]),
        triggeredOn: Enum.toValue(TriggeredOn, str(m[A + "TriggeredOn"])! as never) as TriggeredOn,
        rule: m[A + "Rule"] == null ? null : ctx.getEntity(str(m[A + "Rule"])!) as never,
        condition: !hasScripts(m, "Condition") ? null
            : evalFromXml(m, "Condition", current?.condition, () => WorkflowEventTaskConditionEval.create({})),
        action: !hasScripts(m, "Action") ? null
            : evalFromXml(m, "Action", current?.action, () => WorkflowEventTaskActionEval.create({})),
    });

    await applyWorkflowEventTaskModel(e, model);
}

/**
 * Signum's `MList.Synchronize`: the rows read from the XML, but an EXISTING row wherever one has the same value.
 * Rebuilding every part row made each import (and each preview) see a changed collection on every node that
 * has one, and — through the references — on every connection touching such a node, so an unchanged
 * workflow was never Identical and every import rewrote it.
 */
function keepEqualRows<R>(existing: readonly R[] | null | undefined, incoming: readonly R[], key: (row: R) => string): R[] {
    const unused = [...existing ?? []];
    return incoming.map(row => {
        const i = unused.findIndex(e => key(e) === key(row));
        return i < 0 ? row : unused.splice(i, 1)[0]!;
    });
}

export function buttonOptionFromXml(x: Record<string, unknown>): ButtonOptionEmbedded {
    return ButtonOptionEmbedded.create({
        name: str(x[A + "Name"])!,
        style: Enum.toValue(BootstrapStyle, str(x[A + "Style"])! as never) as BootstrapStyle,
        withConfirmation: bool(x[A + "WithConfirmation"]),
    });
}

function timeSpanFromXml(x: Record<string, unknown>): TimeSpanEmbedded {
    return TimeSpanEmbedded.create({
        days: toInt(num(x[A + "Days"]) ?? 0),
        hours: toInt(num(x[A + "Hours"]) ?? 0),
        minutes: toInt(num(x[A + "Minutes"]) ?? 0),
        seconds: toInt(num(x[A + "Seconds"]) ?? 0),
    });
}

function setDiagramXmlAndMixins(entity: IWorkflowObjectEntity, x: Record<string, unknown>, ctx: IFromXmlContext): void {
    const value = text(x["DiagramXml"]);
    if (value == null)
        throw new Error("A workflow object without its DiagramXml cannot be imported");
    entity.xml ??= WorkflowXmlEmbedded.create({});
    if (entity.xml.diagramXml !== value)
        entity.xml.diagramXml = value;
    UserAssetsImporter.fromXmlMixins(entity, x, ctx);
}

/**
 * A symbol reference that may be ABSENT — but a Signum-exported script in its place is an error, not a
 * silent null (the divergence the header explains).
 */

// ---- fast-xml-parser helpers ---------------------------------------------------------------------------

/** The guids of the other assets a workflow's nodes point at: what setActivity / setEvent / setConnection /
 *  applyEventTaskModel read through `ctx.getEntity`. A sub-workflow that is the workflow itself is not one. */
export function referencedAssets(workflow: WorkflowEntity, xml: Record<string, unknown>): string[] {
    const guids = new Set<string>();
    const add = (value: unknown): void => {
        const guid = str(value);
        if (guid != null && guid !== String(workflow.id))
            guids.add(guid);
    };
    for (const a of list(xml["Activity"])) {
        add(first(a["SubWorkflow"])?.[A + "Workflow"]);
        const script = first(a["Script"]);
        add(script?.[A + "Script"]);
        add(script?.[A + "RetryStrategy"]);
    }
    for (const e of list(xml["Event"])) {
        add(first(e["Timer"])?.[A + "Condition"]);
        add(first(e["WorkflowEventTaskModel"])?.[A + "Rule"]);
    }
    for (const c of list(xml["Connection"])) {
        add(c[A + "Condition"]);
        add(c[A + "Action"]);
    }
    return [...guids];
}

/** A lane's `<Actors>`, through `parseLite` — the lite-conflict seam, keyed by the actors' route. */
function parseLaneActors(laneXml: Record<string, unknown>, ctx: IFromXmlContext): Lite<Entity>[] {
    const actorKeys = arr(laneXml["Actors"], "Actor").map(a => str(a["#text"]) ?? "").filter(k => k !== "");
    return actorKeys.map(k => ctx.parseLite(k, "(WorkflowLane).actors")).notNull();
}

function byBpmnId(value: unknown): Map<string, Record<string, unknown>> {
    return new Map(list(value).map(x => [str(x[A + "BpmnElementId"])!, x]));
}

/** The text (or CDATA) of a child element; `undefined` when absent. */
function text(value: unknown): string | undefined {
    return str(list(value)[0]?.["#text"]);
}

/** Signum writes the round-trip format (`o`), whose offset a PlainDateTime does not take. */
function expirationDateFromXml(xml: Record<string, unknown>): Temporal.PlainDateTime | null {
    const exp = str(xml[A + "ExpirationDate"]);
    return exp == null ? null : Temporal.PlainDateTime.from(exp.replace(/(Z|[+-]\d{2}:\d{2})$/, ""));
}

function mapGet<V>(map: Map<string, V>, key: string, what: string): V {
    const value = map.get(key);
    if (value == null)
        throw new Error(`${what} '${key}' not found`);
    return value;
}
