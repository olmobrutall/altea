import type { SchemaBuilder } from "@altea/altea/server/schema";
import type { StablePromise } from "@altea/altea/server/stablePromise";
import type { Lite } from "@altea/altea/data/lite";
import { PropertyRoute } from "@altea/altea/data/propertyRoute";
import { PropertyRouteTranslationLogic } from "@altea/altea/server/propertyRouteTranslation";
import { ToolbarLogic } from "@altea/altea-toolbar/server/ToolbarLogic";
import { WorkflowEntity, type WorkflowConfigurationEmbedded } from "../data/Workflow";
import { WorkflowLogic } from "./WorkflowLogic";
import { CaseActivityLogic } from "./CaseActivityLogic";
import { WorkflowEventTaskLogic } from "./WorkflowEventTaskLogic";
import { WorkflowServer } from "./WorkflowServer";
import type { WorkflowNodeGraph } from "./WorkflowNodeGraph";
import type { WorkflowLaneEntity } from "../data/WorkflowNodes";

// Port of Signum.Workflow's WorkflowLogicStarter.cs — the ONE call an app makes. See
// port/Workflow.md.
//
// `TypeHelpLogic` (the C#-source browser that fed Signum's eval editors) is not started here; it
// goes with the Eval deferral. The HTTP surface is mounted from here rather than from WorkflowLogic.start,
// because it needs all three logic layers to be registered first.

export namespace WorkflowLogicStarter {
    export function start(sb: SchemaBuilder,
        getConfiguration: () => StablePromise<WorkflowConfigurationEmbedded>): void {
        WorkflowLogic.start(sb, getConfiguration);
        CaseActivityLogic.start(sb);
        WorkflowEventTaskLogic.start(sb);

        // The TOOLBAR content config for a Workflow element (Signum's ToolbarContentConfig<WorkflowEntity> in
        // WorkflowLogic.Start): shown when the role may read the workflow AND the current user may start a
        // case of it. Registered here rather than in WorkflowLogic.start because the start check needs
        // CaseActivityLogic.getActors.
        ToolbarLogic.registerContentConfig(WorkflowEntity, {
            defaultLabel: async lite => {
                const wf = (await graphOf(lite)).workflow;
                return PropertyRouteTranslationLogic.translatedField(wf.toLite(),
                    PropertyRoute.root(WorkflowEntity).add("name"), wf.name) ?? wf.name;
            },
            isAuthorized: async lite => {
                const g = await graphOf(lite);
                return await ToolbarLogic.inMemoryFilter(g.workflow)
                    && await g.isStartCurrentUser(WorkflowLogic.isCurrentUserActor as never,
                        ((lane: WorkflowLaneEntity) => CaseActivityLogic.getActors(lane, null)) as never);
            },
        });

        if (sb.webBuilder)
            WorkflowServer.start(sb.webBuilder);
    }

    /** The cached graph behind a workflow lite (Signum's `WorkflowGraphLazy.Value.GetOrCreate(lite)`). */
    async function graphOf(lite: Lite<WorkflowEntity>): Promise<WorkflowNodeGraph> {
        const g = (await WorkflowLogic.workflowGraphLazy.value()).get(lite.key());
        if (g == null)
            throw new Error(`Workflow '${String(lite.id)}' not found`);
        return g;
    }
}
