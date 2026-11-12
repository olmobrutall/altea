import { test, describe } from "vitest";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import "@altea/altea/data/globals";
import { MixinEntity, type Entity } from "@altea/altea/data/entity";
import { reflect } from "@altea/altea/data/reflection";
import { MixinDeclarations } from "@altea/altea/data/mixinDeclarations";
import type { Lite } from "@altea/altea/data/lite";
import {
    UserAssetsImporter, parseAssets, type IFromXmlContext, type IToXmlContext,
} from "@altea/altea-user-assets/server/UserAssetsImportExport";
import { first } from "@altea/altea-user-assets/server/XmlUtils";
import { WorkflowEntity, WorkflowMainEntityStrategy, type IWorkflowNodeEntity } from "@altea/altea-workflow/data/Workflow";
import {
    BootstrapStyle, ButtonOptionEmbedded, ConnectionType, WorkflowActivityEntity, WorkflowActivityType,
    WorkflowConnectionEntity, WorkflowEventEntity, WorkflowEventType, WorkflowGatewayDirection,
    WorkflowGatewayEntity, WorkflowGatewayModel, WorkflowGatewayType, WorkflowLaneEntity, WorkflowPoolEntity,
} from "@altea/altea-workflow/data/WorkflowNodes";
import { WorkflowActionEntity } from "@altea/altea-workflow/data/WorkflowAction";
import { WorkflowConditionEntity } from "@altea/altea-workflow/data/WorkflowCondition";
import { WorkflowTimerConditionEntity } from "@altea/altea-workflow/data/WorkflowTimerCondition";
import { WorkflowScriptEntity, WorkflowScriptRetryStrategyEntity } from "@altea/altea-workflow/data/WorkflowScript";
import {
    setWorkflow, setPool, setLane, setActivity, setEvent, setGateway, setConnection,
    buttonOptionXml, buttonOptionFromXml, workflowFromXml, referencedAssets,
} from "@altea/altea-workflow/server/WorkflowXml";

// The readers of the Workflow asset over a Signum export: attributes come back under the parser's `@_`
// prefix and every child element as an array, so a reader that misses either silently drops the field.

function sampleXml(): string {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (; ;) {
        const file = path.join(dir, "test", "samples", "signumWorkflow.xml");
        if (existsSync(file))
            return readFileSync(file, "utf8");
        const parent = path.dirname(dir);
        if (parent === dir)
            throw new Error("signumWorkflow.xml not found");
        dir = parent;
    }
}

function saved<E extends Entity>(e: E, id: string): E {
    e.id = id as never;
    e.isNew = false;
    return e;
}

const assets = parseAssets(sampleXml());
const byGuid = new Map(assets.map(a => [a.guid, a]));
const workflowXml = assets.find(a => a.elementName === "Workflow")!.obj;

const referenced: Record<string, Entity> = {
    "3e112b1f-6842-46e8-a84f-3cfe4865e11a": saved(new WorkflowActionEntity(), "3e112b1f-6842-46e8-a84f-3cfe4865e11a"),
    "b5352eed-2621-41db-b1ae-33359518237e": saved(new WorkflowConditionEntity(), "b5352eed-2621-41db-b1ae-33359518237e"),
    "7d0f0c51-3c3e-4e43-9d3a-0f4f2b7f1a10": saved(new WorkflowTimerConditionEntity(), "7d0f0c51-3c3e-4e43-9d3a-0f4f2b7f1a10"),
    "a0c9a3e2-6a51-4c39-9a9c-5d1f2f1d2e01": saved(new WorkflowScriptEntity(), "a0c9a3e2-6a51-4c39-9a9c-5d1f2f1d2e01"),
    "c4b7e2d1-9f0a-4b8e-8a7d-1e2f3a4b5c6d": saved(new WorkflowScriptRetryStrategyEntity(), "c4b7e2d1-9f0a-4b8e-8a7d-1e2f3a4b5c6d"),
};

const ctx = {
    isPreview: false,
    getType: (cleanName: string) => ({ entityOrNull: { cleanName } }),
    getEntity: (guid: string) => {
        assert.ok(byGuid.has(guid) || guid === "1e10cb51-bf56-4494-ab95-5bf10243bf26", `unknown guid ${guid}`);
        return referenced[guid] ?? assert.fail(`no entity for ${guid}`);
    },
    parseLite: (key: string) => ({ key: () => key }) as unknown as Lite<Entity>,
} as unknown as IFromXmlContext;

function child(name: string, bpmnElementId: string): Record<string, unknown> {
    const found = (workflowXml[name] as Record<string, unknown>[])
        .find(x => x["@_BpmnElementId"] === bpmnElementId);
    assert.ok(found, `${name} ${bpmnElementId}`);
    return found;
}

describe("Workflow asset import of a Signum export", () => {

    const workflow = saved(new WorkflowEntity(), "1e10cb51-bf56-4494-ab95-5bf10243bf26");
    setWorkflow(workflow, workflowXml, ctx);

    const pool = saved(new WorkflowPoolEntity(), "pool");
    setPool(pool, child("Pool", "Participant_0wlysub"), ctx);
    const pools = new Map([["Participant_0wlysub", pool]]);

    const lane = saved(new WorkflowLaneEntity(), "lane");
    setLane(lane, child("Lane", "Lane_0n1kycp"), pools, ctx);
    const lanes = new Map([["Lane_0n1kycp", lane]]);

    test("the workflow's own attributes", () => {
        assert.equal(workflow.name, "Order review");
        assert.equal((workflow.mainEntityType as unknown as { cleanName: string }).cleanName, "Order");
        assert.deepEqual(workflow.mainEntityStrategies.map(s => s.strategy),
            [WorkflowMainEntityStrategy.CreateNew, WorkflowMainEntityStrategy.SelectByUser]);
        assert.equal(workflow.expirationDate?.toString(), "2030-12-31T00:00:00");
    });

    test("pool and lane", () => {
        assert.equal(pool.name, "Review");
        assert.match(pool.xml.diagramXml, /^<bpmndi:BPMNShape .*bpmnElement="Participant_0wlysub"/);

        assert.equal(lane.name, "Reviewer");
        assert.equal(lane.pool, pool);
        assert.deepEqual(lane.actors.map(a => a.actor.key()), ["Role;7"]);
        assert.equal(lane.actorsEval?.scriptCS, "new List<Lite<Entity>>{ e.Owner }");
        assert.equal(lane.useActorEvalForStart, true);
        assert.equal(lane.combineActorAndActorEvalWhenContinuing, false);
        assert.match(lane.xml.diagramXml, /bpmnElement="Lane_0n1kycp"/);
    });

    const activities = new Map<string, WorkflowActivityEntity>();
    const activity = async (id: string) => {
        const a = saved(new WorkflowActivityEntity(), id);
        await setActivity(a, child("Activity", id), lanes, workflow, ctx);
        activities.set(id, a);
        return a;
    };

    test("a decision activity", async () => {
        const a = await activity("Activity_1guhvv8");
        assert.equal(a.lane, lane);
        assert.equal(a.name, "Review");
        assert.equal(a.type, WorkflowActivityType.Decision);
        assert.equal(a.requiresOpen, true);
        assert.equal(a.estimatedDuration, 2.5);
        assert.equal(a.viewName, "OrderReview");
        assert.equal(a.comments, "Check the order");
        assert.deepEqual(a.viewNameProps.map(p => [p.prop.name, p.prop.expression]), [["readOnly", "e.Closed"]]);
        assert.deepEqual(a.decisionOptions.map(d => [d.option.name, d.option.style, d.option.withConfirmation]), [
            ["Approve", BootstrapStyle.Success, true],
            ["Reject", BootstrapStyle.Danger, false],
        ]);
        assert.equal(a.customNextButton?.name, "Rate");
        assert.equal(a.customNextButton?.style, BootstrapStyle.Primary);
        assert.equal(a.customNextButton?.withConfirmation, false);
        assert.equal(a.userHelp, "<p>Rate the order</p>");
        assert.equal(a.subWorkflow, null);
        assert.equal(a.script, null);
        assert.match(a.xml.diagramXml, /bpmnElement="Activity_1guhvv8"/);
    });

    test("a script activity", async () => {
        const a = await activity("Activity_0ff76lg");
        assert.equal(a.type, WorkflowActivityType.Script);
        assert.equal(a.script?.script.id, "a0c9a3e2-6a51-4c39-9a9c-5d1f2f1d2e01");
        assert.equal(a.script?.retryStrategy, referenced["c4b7e2d1-9f0a-4b8e-8a7d-1e2f3a4b5c6d"]);
        assert.equal(a.customNextButton, null);
        assert.equal(a.userHelp, null);
        assert.equal(a.comments, null);
        assert.equal(a.requiresOpen, false);
    });

    test("a sub-workflow activity", async () => {
        const a = await activity("Activity_1qaburs");
        assert.equal(a.subWorkflow?.workflow, workflow);
        assert.equal(a.subWorkflow?.subEntitiesEval.scriptCS, "return new[] { e };");
    });

    test("events", async () => {
        if (activities.size === 0)
            await activity("Activity_1guhvv8");

        const start = saved(new WorkflowEventEntity(), "start");
        setEvent(start, child("Event", "StartEvent_1"), lanes, activities, ctx);
        assert.equal(start.name, "Start");
        assert.equal(start.type, WorkflowEventType.Start);
        assert.equal(start.lane, lane);
        assert.equal(start.timer, null);
        assert.equal(start.boundaryOf, null);

        const finish = saved(new WorkflowEventEntity(), "finish");
        setEvent(finish, child("Event", "Event_0yaitu5"), lanes, activities, ctx);
        assert.equal(finish.name, null);
        assert.equal(finish.type, WorkflowEventType.Finish);

        const timer = saved(new WorkflowEventEntity(), "timer");
        setEvent(timer, child("Event", "Event_0lw4dnc"), lanes, activities, ctx);
        assert.equal(timer.type, WorkflowEventType.BoundaryInterruptingTimer);
        assert.equal(timer.boundaryOf?.id, "Activity_1guhvv8");
        const d = timer.timer?.duration;
        assert.deepEqual([d?.days, d?.hours, d?.minutes, d?.seconds], [7, 1, 2, 3]);
        assert.equal(timer.timer?.condition?.id, "7d0f0c51-3c3e-4e43-9d3a-0f4f2b7f1a10");
        assert.equal(timer.timer?.avoidExecuteConditionByTimer, true);
    });

    test("the event task model's attributes and scripts", () => {
        const m = first(child("Event", "Event_1q2z7wd")["WorkflowEventTaskModel"])!;
        assert.equal(m["@_Suspended"], "True");
        assert.equal(m["@_TriggeredOn"], "ConditionIsTrue");
        assert.equal(String(m["Condition"]), "return e.Pending;");
        assert.equal(String(m["Action"]), "return new List<Order> { e };");
    });

    test("gateway", () => {
        const g = saved(new WorkflowGatewayEntity(), "gateway");
        setGateway(g, child("Gateway", "Gateway_0yml23o"), lanes, ctx);
        assert.equal(g.name, "Approved?");
        assert.equal(g.lane, lane);
        assert.equal(g.type, WorkflowGatewayType.Exclusive);
        assert.equal(g.direction, WorkflowGatewayDirection.Split);
    });

    test("connections", () => {
        const nodes = new Map<string, IWorkflowNodeEntity>(["StartEvent_1", "Activity_1guhvv8", "Gateway_0yml23o",
            "Event_0yaitu5"].map(id => [id, { bpmnElementId: id } as unknown as IWorkflowNodeEntity]));
        const nodeOf = (id: string) => nodes.get(id) ?? assert.fail(`no node ${id}`);

        const normal = saved(new WorkflowConnectionEntity(), "normal");
        setConnection(normal, child("Connection", "Flow_0tyqx7u"), nodeOf, ctx);
        assert.equal(normal.type, ConnectionType.Normal);
        assert.equal(normal.from, nodes.get("StartEvent_1"));
        assert.equal(normal.to, nodes.get("Activity_1guhvv8"));
        assert.equal(normal.action?.id, "3e112b1f-6842-46e8-a84f-3cfe4865e11a");
        assert.equal(normal.condition, null);
        assert.equal(normal.name, null);
        assert.equal(normal.order, null);

        const decision = saved(new WorkflowConnectionEntity(), "decision");
        setConnection(decision, child("Connection", "Flow_0t1i9f4"), nodeOf, ctx);
        assert.equal(decision.name, "Yes");
        assert.equal(decision.type, ConnectionType.Decision);
        assert.equal(decision.decisionOptionName, "Approve");
        assert.equal(decision.condition?.id, "b5352eed-2621-41db-b1ae-33359518237e");
        assert.equal(decision.order, 2);
    });
});

describe("Workflow asset round trip", () => {

    UserAssetsImporter.register<WorkflowActionEntity>({
        elementName: "WfButtonProbe",
        create: () => new WorkflowActionEntity(),
        load: async () => undefined,
        save: async () => { },
        toXml: () => ({
            CustomNextButton: buttonOptionXml(ButtonOptionEmbedded.create({
                name: "Go", style: BootstrapStyle.Warning, withConfirmation: true,
            })),
        }),
        fromXml: () => { },
    });

    test("a confirmed button keeps its confirmation", async () => {
        const xml = await UserAssetsImporter.toXml([saved(new WorkflowActionEntity(), "5b0e3c1a-0000-4000-8000-000000000001")]);
        const b = buttonOptionFromXml(first(parseAssets(xml)[0].obj["CustomNextButton"])!);
        assert.equal(b.name, "Go");
        assert.equal(b.style, BootstrapStyle.Warning);
        assert.equal(b.withConfirmation, true);
    });
});

@reflect
class DelegationProbeMixin extends MixinEntity {
    doNotDelegate: boolean = false;
}

describe("Mixins of the workflow objects", () => {

    MixinDeclarations.register(WorkflowGatewayEntity, DelegationProbeMixin);
    MixinDeclarations.register(WorkflowGatewayModel, DelegationProbeMixin);
    UserAssetsImporter.registerMixin(DelegationProbeMixin, {
        toXml: (m, element) => {
            if (m.doNotDelegate)
                element["@_DoNotDelegate"] = m.doNotDelegate;
        },
        fromXml: (m, element) => { m.doNotDelegate = element["@_DoNotDelegate"] === "true"; },
    });

    const lanes = new Map([["Lane_0n1kycp", saved(new WorkflowLaneEntity(), "lane")]]);

    test("an import reads the mixin from the node's element", () => {
        const g = saved(WorkflowGatewayEntity.create({}), "gateway");
        setGateway(g, { ...child("Gateway", "Gateway_0yml23o"), "@_DoNotDelegate": "true" }, lanes, ctx);
        assert.equal(g.mixin(DelegationProbeMixin).doNotDelegate, true);

        setGateway(g, child("Gateway", "Gateway_0yml23o"), lanes, ctx);
        assert.equal(g.mixin(DelegationProbeMixin).doNotDelegate, false);
    });

    test("an export writes it", () => {
        const g = WorkflowGatewayEntity.create({});
        g.mixin(DelegationProbeMixin).doNotDelegate = true;
        const element: Record<string, unknown> = {};
        UserAssetsImporter.toXmlMixins(g, element, {} as IToXmlContext);
        assert.equal(element["@_DoNotDelegate"], true);
    });

    test("the designer's model carries it both ways", () => {
        const g = WorkflowGatewayEntity.create({
            name: "Approved?", type: WorkflowGatewayType.Exclusive, direction: WorkflowGatewayDirection.Split,
        });
        g.mixin(DelegationProbeMixin).doNotDelegate = true;

        const model = g.getModel() as WorkflowGatewayModel;
        assert.equal(model.mixin(DelegationProbeMixin).doNotDelegate, true);

        model.mixin(DelegationProbeMixin).doNotDelegate = false;
        g.setModel(model);
        assert.equal(g.mixin(DelegationProbeMixin).doNotDelegate, false);
    });
});

describe("Workflow asset preview", () => {

    // Signum's preview walks the lanes, and its ParseLite of a lane actor is where an actor this database lacks
    // becomes a lite conflict. Without it the import inserted the dangling id and failed on the foreign key.
    test("reads every lane actor through parseLite, with the actors' route, and writes nothing", async () => {
        const read: { key: string; route: string | undefined }[] = [];
        const previewCtx = {
            ...ctx,
            isPreview: true,
            parseLite: (key: string, route?: string) => {
                read.push({ key, route });
                return ({ key: () => key }) as unknown as Lite<Entity>;
            },
        } as unknown as IFromXmlContext;

        const workflow = new WorkflowEntity();
        await workflowFromXml(workflow, workflowXml, previewCtx);

        assert.deepEqual(read.filter(r => r.route === "(WorkflowLane).actors"),
            [{ key: "Role;7", route: "(WorkflowLane).actors" }]);
        assert.equal(workflow.isNew, true, "a preview saves nothing");
    });
});

describe("Workflow asset import order", () => {

    // The workflow importer saves its nodes as it goes, so the assets they point at are saved first (Signum's
    // depth-first GetEntity): a script activity inserted before its WorkflowScript failed on the foreign key.
    test("the assets a workflow's nodes point at, without the workflow itself", () => {
        const workflow = saved(new WorkflowEntity(), "1e10cb51-bf56-4494-ab95-5bf10243bf26");
        assert.deepEqual(referencedAssets(workflow, workflowXml).sort(), [
            "3e112b1f-6842-46e8-a84f-3cfe4865e11a", // a connection's action
            "7d0f0c51-3c3e-4e43-9d3a-0f4f2b7f1a10", // a timer's condition
            "a0c9a3e2-6a51-4c39-9a9c-5d1f2f1d2e01", // a script activity's script
            "b5352eed-2621-41db-b1ae-33359518237e", // a connection's condition
            "c4b7e2d1-9f0a-4b8e-8a7d-1e2f3a4b5c6d", // its retry strategy
        ]);
    });
});
