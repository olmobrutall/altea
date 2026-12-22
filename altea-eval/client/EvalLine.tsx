import * as React from "react";
import { FormGroup } from "@altea/altea/client/Lines/FormGroup";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import { useForceUpdate } from "@altea/altea/client/Hooks";
import type { MonacoMarker } from "@altea/altea-monaco/client/MonacoComponent";
import CSharpMonaco from "@altea/altea-monaco/client/CSharpMonaco";
import CollapsableCard from "@altea/altea/client/Components/CollapsableCard";
import { isLegacyMode } from "@altea/altea/data/registration";
import { EvalMonaco } from "./EvalMonaco";
import { EvalMessage, isExpressionScript, evalOpeningLine, evalClosingLine, type EvalEmbedded, type EvalFunction } from "../data/Eval";

// One line for the whole editor sandwich: the generated IMPORTS and SIGNATURE above, the script, the
// closing brace below — so the author sees the whole function even though only the body is stored. ONE
// line, because there are eight of them in altea-workflow alone and they differ only in the signature.
//
// The sandwich used to be three ELEMENTS: a `<pre>`, an editor, a `<pre>`. It is now one MODEL, with
// everything but the script banded and refusing edits (see MonacoComponent). That is not cosmetic — a
// function body means nothing to a type checker on its own, and this is what lets Monaco see the
// parameters and the imports the script is written against (see EvalMonaco).
//
// In legacy mode a collapsed card below holds `scriptCS`, the C# twin the Signum application sharing the
// database compiles — a plain C# editor, since nothing here can check it.
//
// The COMPILE ERRORS still come back as an ordinary field error on `scriptTS` — `EvalEmbedded`'s validator
// is what produces them — so they render through the FormGroup like any other validation message, and
// every line they name is marked in the editor. Monaco's own diagnostics are the fast feedback; the
// server's are the verdict.
//
// See port/Eval.md.

export interface EvalLineProps<F extends EvalFunction> {
    ctx: TypeContext<EvalEmbedded<F>>;
    /**
     * The generated function's parameter list, e.g. `"e: OrderEntity, ctx: WorkflowTransitionContext"`.
     *
     * The SAME three inputs the eval's own `compile()` hands `EvalEmbedded.wrap`, so the signature above the
     * editor is the one the server really generates rather than a hand-written approximation of it. It used
     * to be a prose `signature` string, which is how the editor came to show a NON-async wrapper for an
     * async eval — flagging every `await` an author wrote, in a script the server compiles happily.
     */
    parameters: string;
    /** Its LOGICAL return type, e.g. `"boolean"`. Emitted as `Promise<Awaited<…>>` when {@link isAsync}. */
    returnType: string;
    /** `async`, when the script may `await`. */
    isAsync?: boolean;
    /** The same declarations the eval's `compile()` hands `EvalEmbedded.wrap`. */
    declarations?: string[];
    /** The script is the body of a quoted lambda — see `EvalWrapperOptions.quotedExpression`. */
    quotedExpression?: boolean;
    label?: React.ReactNode;
    height?: number;
}

export function EvalLine<F extends EvalFunction>(p: EvalLineProps<F>): React.JSX.Element {
    const forceUpdate = useForceUpdate();
    const ctx = p.ctx;
    const scriptCtx = ctx.subCtx(q(e => e.scriptTS));

    function handleCodeChange(newScript: string): void {
        ctx.value.scriptTS = newScript;
        forceUpdate();
    }

    function handleCSharpChange(newScript: string): void {
        ctx.value.scriptCS = newScript;
        forceUpdate();
    }

    const markers = React.useMemo(() => errorMarkers(scriptCtx.error), [scriptCtx.error]);

    const script = ctx.value.scriptTS ?? "";
    // What `EvalEmbedded.wrap` does to an expression, on lines of their own: the fences are whole lines.
    const expression = !p.quotedExpression && script.trim() !== "" && isExpressionScript(script);

    return (
        <>
        <FormGroup ctx={ctx} label={p.label ?? scriptCtx.niceName()} error={scriptCtx.error}>
            {() => (
                <EvalMonaco code={script}
                    header={[
                        ...p.declarations?.length ? [{ text: p.declarations.join("\n") }] : [],
                        { text: evalOpeningLine(p) },
                        ...expression ? [{ text: "return (", hidden: true }] : [],
                    ]}
                    footer={[...expression ? [{ text: ");", hidden: true }] : [], { text: evalClosingLine(p) }]}
                    subject={ctx.value}
                    isReadOnly={ctx.readOnly}
                    height={p.height}
                    markers={markers}
                    fenceHint={EvalMessage.TheWrapperIsGeneratedEditTheScriptBetweenTheBraces.niceToString()}
                    onChange={handleCodeChange} />
            )}
        </FormGroup>
        {isLegacyMode() &&
            <CollapsableCard header={ctx.subCtx(q(e => e.scriptCS)).niceName()} size="xs"
                defaultOpen={script.trim() === "" && (ctx.value.scriptCS ?? "").trim() !== ""}>
                <CSharpMonaco script={ctx.value.scriptCS ?? ""} isReadOnly={ctx.readOnly}
                    height={p.height} onChange={handleCSharpChange} />
            </CollapsableCard>}
        </>
    );
}

/**
 * Every `Line {n}: {message}` in a compile error, as a marker. The numbers are already relative to the
 * SCRIPT — the compiler subtracts the generated wrapper before reporting — which is exactly what the
 * editor wants, and one error message can name several lines.
 */
function errorMarkers(error: string | undefined): MonacoMarker[] {
    if (error == null)
        return [];

    return [...error.matchAll(/^\s*Line (\d+): (.*)$/gm)]
        .map(m => ({ line: Number(m[1]), message: m[2] }));
}

