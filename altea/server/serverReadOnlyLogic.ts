import { BaseEntity, type Type } from "../data/entity";
import { forEachField } from "../data/changes";
import type { FieldInfo, FieldInfoOf } from "../data/reflection";
import { Lite } from "../data/lite";
import { ServerReadOnly } from "../data/serverReadOnly";
import { exploreModifiables } from "./graphExplorer";

/** True when the member is read-only for this instance; `undefined` / false says nothing. May read the database. */
export type ServerReadOnlyRule<T> = (entity: T, fi: FieldInfoOf<T>) => boolean | undefined | Promise<boolean | undefined>;

/**
 * Read-only rules only the SERVER can answer — Signum's `PropertyValidator.IsReadonly` event and
 * `Validator.GlobalIsReadonly` registered from server logic, whose result its serializer sends as
 * `propsMeta`. A rule that needs nothing but the entity belongs in `data/` as `@isReadOnly`, which runs on
 * both tiers; one that reads the database or server state is registered here.
 *
 * The rules are asked for every modifiable an API response carries, before it is serialized, and for the
 * stored original a save is applied onto, so the write gate keeps the stored value of such a member.
 */
export namespace ServerReadOnlyLogic {
    const byType = new Map<Function, ServerReadOnlyRule<any>[]>();
    const global: ServerReadOnlyRule<BaseEntity>[] = [];

    /** A rule about the members of `type` (and its subclasses). */
    export function register<T extends BaseEntity>(type: Type<T>, rule: ServerReadOnlyRule<T>): void {
        let rules = byType.get(type);
        if (rules == null)
            byType.set(type, rules = []);
        rules.push(rule);
    }

    /** Signum's `Validator.GlobalIsReadonly`: a rule about every modifiable. */
    export function registerGlobal(rule: (entity: BaseEntity, fi: FieldInfo) => boolean | undefined | Promise<boolean | undefined>): void {
        global.push(rule as ServerReadOnlyRule<BaseEntity>);
    }

    export function hasRules(): boolean {
        return byType.size > 0 || global.length > 0;
    }

    /** Evaluates the rules for every modifiable reachable from `roots` (entities, packs, arrays of them). */
    export async function evaluate(roots: unknown): Promise<void> {
        if (!hasRules())
            return;

        for (const m of exploreModifiables(entitiesIn(roots))) {
            const rules = rulesFor(m);
            if (rules.length === 0)
                continue;

            const members = new Set<string>();
            const fields: FieldInfo[] = [];
            forEachField(m, fi => fields.push(fi));
            for (const fi of fields) {
                for (const rule of rules) {
                    if (await rule(m, fi as FieldInfoOf<BaseEntity>) === true) {
                        members.add(fi.name);
                        break;
                    }
                }
            }
            ServerReadOnly.setEvaluated(m, members);
        }
    }

    function rulesFor(m: BaseEntity): ServerReadOnlyRule<BaseEntity>[] {
        const result: ServerReadOnlyRule<BaseEntity>[] = [];
        for (let proto = Object.getPrototypeOf(m); proto != null && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
            const rules = byType.get(proto.constructor);
            if (rules != null)
                result.push(...rules);
        }
        result.push(...global);
        return result;
    }

    /** The modifiables a response value holds: itself, or inside the arrays and plain objects (an EntityPack) around it. */
    function entitiesIn(value: unknown, depth = 0, out: BaseEntity[] = []): BaseEntity[] {
        if (value == null || typeof value !== "object" || depth > 4)
            return out;
        if (value instanceof BaseEntity)
            out.push(value);
        else if (value instanceof Lite) {
            const e = value.entityOrNull;
            if (e != null)
                out.push(e);
        }
        else if (Array.isArray(value))
            value.forEach(v => entitiesIn(v, depth + 1, out));
        else if (Object.getPrototypeOf(value) === Object.prototype)
            Object.values(value).forEach(v => entitiesIn(v, depth + 1, out));
        return out;
    }
}
