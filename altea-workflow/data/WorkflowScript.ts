import { reflect, init } from "@altea/altea/data/reflection";
import { Entity } from "@altea/altea/data/entity";
import { entity, primaryKey, uniqueIndex, quoted, bindParent, legacyOnly } from "@altea/altea/data/decorators";
import { stringLengthValidator, validate, ValidationMessage } from "@altea/altea/data/validators";
import { Temporal, type int } from "@altea/altea/data/basics";
import { Clock } from "@altea/altea/data/utils/clock";
import type { ExecuteSymbol, DeleteSymbol, ConstructSymbol, From } from "@altea/altea/data/operations";
import { TypeEntity } from "@altea/altea/data/typeEntity";
import { type IUserAssetEntity } from "@altea/altea-user-assets/data/UserAssets";
import { EvalEmbedded, type CompilationResult } from "@altea/altea-eval/data/Eval";
import type { IWorkflowScriptExecutor } from "./WorkflowEval";
import { mixin } from "@altea/altea/data/mixinDeclarations";
import { CodeSyncMixin } from "@altea/altea-user-assets/data/AssetSync";

// Port of Signum.Workflow's WorkflowScript.cs + WorkflowScriptRetryStrategy.cs — the body of a SCRIPT
// activity (an unattended step the script runner executes) and the back-off rule used when it throws.
//
// altea divergences:
//  - `Eval` keeps Signum's shape (a stored script — see WorkflowEval.ts), including
//    `WorkflowScriptEval.CustomTypes`, which is two-language like the script itself: `customTypesTS` is
//    emitted into the generated module above the function, `customTypesCS` is the C# twin a Signum
//    application sharing the database compiles (legacy mode only).
//  - `Guid` → a uuid PRIMARY KEY (the IUserAssetEntity convention).

@primaryKey("uuid")
@entity("Shared", "Master")
@mixin(() => [CodeSyncMixin])
export class WorkflowScriptEntity extends Entity implements IUserAssetEntity {

    @uniqueIndex
    @stringLengthValidator({ min: 3, max: 100 })
    name: string;

    mainEntityType: TypeEntity;

    @bindParent
    eval: WorkflowScriptEval;

    @quoted

    toString(): string {
        return this.name;
    }
}

/** The body of a SCRIPT activity, run unattended by the script runner. */
@reflect
export class WorkflowScriptEval extends EvalEmbedded<IWorkflowScriptExecutor> {
    /**
     * Extra helper declarations (types, functions) the script uses, emitted into the generated module
     * above the function — as Signum emits its `CustomTypes` into the script's generated C# namespace.
     */
    @stringLengthValidator({ multiLine: true })
    customTypesTS: string | null = null;

    /** The C# twin a Signum application sharing the database compiles. Mapped in legacy mode only. */
    @legacyOnly
    @stringLengthValidator({ multiLine: true })
    customTypesCS: string | null = null;

    protected override compile(): Promise<CompilationResult<IWorkflowScriptExecutor>> {
        const mainEntityType = this.owner(WorkflowScriptEntity).mainEntityType.className;

        return this.wrap({
            parameters: `e: ${mainEntityType}, ctx: WorkflowScriptContext`,
            returnType: "void",
            isAsync: true,
            // One entry per LINE: `wrap` counts the header's entries to map a diagnostic back to the script.
            declarations: this.customTypesTS?.trim() ? this.customTypesTS.split("\n") : undefined,
        });
    }
}

export namespace WorkflowScriptOperation {
    export const Clone: ConstructSymbol<WorkflowScriptEntity, From<WorkflowScriptEntity>> = init();
    export const Save: ExecuteSymbol<WorkflowScriptEntity> = init();
    export const Delete: DeleteSymbol<WorkflowScriptEntity> = init();
}

// ---- Retry strategy -------------------------------------------------------------------------------------

/** The `Rule` grammar: a comma-separated back-off list, one entry per retry (`"30s, 5m, 1h, 1d"`). */
const retryRuleRegex = /^\s*\d+[smhd](\s*,\s*\d+[smhd])*\s*$/i;
const retryPartRegex = /\d+[smhd]/gi;

@primaryKey("uuid")
@entity("Shared", "Master")
@mixin(() => [CodeSyncMixin])
export class WorkflowScriptRetryStrategyEntity extends Entity implements IUserAssetEntity {

    @uniqueIndex
    @stringLengthValidator({ min: 3, max: 100 })
    // Signum validates the rule with the same regex in PropertyValidation.
    @validate<WorkflowScriptRetryStrategyEntity>(e => retryRuleRegex.test(e.rule ?? "") ? null
        : ValidationMessage._0DoesNotHaveAValid1Format.niceToString(
            WorkflowScriptRetryStrategyEntity.nicePropertyName(q(a => a.rule)), "RetryStrategyRule"))
    @stringLengthValidator({ min: 3, max: 100 })
    rule: string;

    /**
     * When to try again after `retryCount` failures, or null when the rule is exhausted (the case activity
     * then takes its ScriptException connection).
     *
     * altea divergence: C# reads the repeated `(?<part>…)` group's `Captures`, which JavaScript's RegExp does
     * not have — a global match over the parts gives the same list. (The same gap the omnibox parser hit.)
     */
    nextDate(retryCount: int): Temporal.PlainDateTime | null {
        const parts = this.rule?.match(retryPartRegex);
        const part = parts?.[retryCount];
        if (part == null)
            return null;

        const unit = part[part.length - 1].toLowerCase();
        const value = parseInt(part.substring(0, part.length - 1), 10);
        const now = Clock.now;

        switch (unit) {
            case "s": return now.add({ seconds: value });
            case "m": return now.add({ minutes: value });
            case "h": return now.add({ hours: value });
            case "d": return now.add({ days: value });
            default: throw new Error("Unexpected unit " + unit);
        }
    }

    @quoted

    toString(): string {
        return this.rule;
    }
}

export namespace WorkflowScriptRetryStrategyOperation {
    export const Save: ExecuteSymbol<WorkflowScriptRetryStrategyEntity> = init();
    export const Delete: DeleteSymbol<WorkflowScriptRetryStrategyEntity> = init();
}
