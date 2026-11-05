import type * as React from "react";
import type { FunctionalFrameComponent } from "@altea/altea/client/TypeContext";
import type { WorkflowClient } from "./WorkflowClient";

/** Whether the frame component hosts a case activity (a workflow frame). Signum's Signum.Workflow/WorkflowUtils. */
export function isWorkflowFrame(frameComponent: FunctionalFrameComponent | React.Component): frameComponent is FunctionalFrameComponent & WorkflowClient.IHasCaseActivity {
    return (frameComponent as FunctionalFrameComponent & WorkflowClient.IHasCaseActivity).getCaseActivity != null;
}

/** The frame component as a workflow frame; throws when it is not one. */
export function assertWorkflowFrame(frameComponent: FunctionalFrameComponent | React.Component): FunctionalFrameComponent & WorkflowClient.IHasCaseActivity {
    if (!isWorkflowFrame(frameComponent))
        throw new Error("No getCaseActivity found!");
    return frameComponent;
}
