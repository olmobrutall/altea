import * as React from "react";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import { EntityLine } from "@altea/altea/client/Lines/EntityLine";
import { LiteAutocompleteConfig } from "@altea/altea/client/Lines/AutoCompleteConfig";
import { useForceUpdate } from "@altea/altea/client/Hooks";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import { isLegacyMode } from "@altea/altea/data/registration";
import { EvalLine } from "@altea/altea-eval/client/EvalLine";
import { WorkflowScriptEval, type WorkflowScriptEntity } from "../../data/WorkflowScript";
import { WorkflowClient } from "../WorkflowClient";

// Port of Signum.Workflow's Workflow/WorkflowScript.tsx — the name, the main entity type, and the SCRIPT.
//
// altea divergences:
//  - the editor is TypeScript rather than C# (@altea/altea-eval's EvalLine, which draws the
//    signature / editor / closing-brace sandwich; the C# one read `void Execute(OrderEntity e, WorkflowScriptContext ctx)`).
//  - the TypeHelp tree beside the editor is not ported (see EvalLine's header), and neither is the "ctx"
//    button that printed a C# snippet beside it.
//  - changing the main entity type CLEARS the script, exactly as Signum does: a script written against the
//    old type could not compile against the new one.
//  - the custom types are two text areas, the TypeScript ones (also handed to the editor as declarations,
//    as the server's `compile` emits them) and, in legacy mode, the Signum application's C# ones.

export default function WorkflowScript(p: { ctx: TypeContext<WorkflowScriptEntity> }): React.JSX.Element {
    const forceUpdate = useForceUpdate();
    const ctx = p.ctx;
    const cleanName = ctx.value.mainEntityType?.className;

    function handleMainEntityTypeChange(): void {
        // A brand-new entity arrives with no eval at all (altea builds it client-side, and an embedded is
        // not seeded), so this both CREATES it and — Signum's own behaviour — clears a script written
        // against the previous type, which could not compile against the new one.
        ctx.value.eval ??= WorkflowScriptEval.create({ scriptTS: "" });
        ctx.value.eval.scriptTS = "";
        forceUpdate();
    }

    return (
        <div>
            <AutoLine ctx={ctx.subCtx(q(d => d.name))} />
            <EntityLine ctx={ctx.subCtx(q(d => d.mainEntityType))}
                onChange={handleMainEntityTypeChange}
                autocomplete={new LiteAutocompleteConfig((signal, str) =>
                    WorkflowClient.API.findMainEntityType({ subString: str, count: 5 }, signal))}
                find={false} />
            {cleanName != null && ctx.value.eval != null && <>
                <EvalLine ctx={ctx.subCtx(q(d => d.eval))}
                    parameters={`e: ${cleanName}, ctx: WorkflowScriptContext`}
                    returnType="void" isAsync
                    declarations={ctx.value.eval.customTypesTS?.trim() ? ctx.value.eval.customTypesTS.split("\n") : undefined} />
                <AutoLine ctx={ctx.subCtx(q(d => d.eval.customTypesTS))} onChange={forceUpdate} />
                {isLegacyMode() && <AutoLine ctx={ctx.subCtx(q(d => d.eval.customTypesCS))} />}
            </>}
        </div>
    );
}
