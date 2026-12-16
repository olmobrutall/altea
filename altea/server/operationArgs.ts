// The extra arguments of an operation, as its body receives them: an array (so `args[0]` keeps working)
// that is searched BY TYPE, Signum's GetArg / TryGetArg. An operation never takes two arguments of the
// same type — two dates go in one ModelEntity — so the type alone names the argument.
//
// A lookup takes a value already of the requested type first, and otherwise converts a STRING written in
// the type's invariant form: a caller that writes plain JSON (altea-cli) has no dates, lites or enums,
// and the body naming the type is what makes the conversion possible. Never culture-aware:
//
//   Temporal.PlainDate / PlainDateTime / PlainTime / Duration   ISO 8601 ("2026-12-20T09:00")
//   EnumOf(E)                                                    the member name ("Shipped")
//   getLiteArg(T)                                                "Type;id"
//   Primitive("decimal")                                         a JSON number
//
// The converted value replaces the string in the array, so a later lookup (or `args[0]`) sees it.
// The browser sends typed JSON, so for it nothing is ever converted.

import { Temporal, Decimal } from "../data/basics";
import { Entity, BaseEntity } from "../data/entity";
import { Lite } from "../data/lite";
import { cleanTypeName, resolveCleanType } from "../data/registration";
import { argRuntimeType, type Ctor, type TypeRef } from "./typeRefs";
import { ClassType, EnumType, LiteralType, LiteType, TemporalType, type RuntimeType } from "./runtimeTypes";

type Matcher = {
    describe: string;
    /** Already the type. */
    is: (v: unknown) => boolean;
    /** A string in the type's invariant form, converted; undefined when it is not one. */
    from?: (s: string) => unknown;
    /** A value of another JS type the browser may send for this one (a JSON number for a Decimal). */
    coerce?: (v: unknown) => unknown;
};

const TEMPORALS = new Map<Function, string>([
    [Temporal.PlainDate, "PlainDate"], [Temporal.PlainDateTime, "PlainDateTime"],
    [Temporal.PlainTime, "PlainTime"], [Temporal.Duration, "Duration"], [Temporal.Instant, "Instant"],
]);

function temporalMatcher(ctor: Function, name: string): Matcher {
    return {
        describe: name,
        is: v => v instanceof ctor,
        from: s => { try { return (ctor as unknown as { from(s: string): unknown }).from(s); } catch { return undefined; } },
    };
}

function liteMatcher(entityType: Function): Matcher {
    const clean = cleanTypeName(entityType as never);
    return {
        describe: `Lite<${clean}>`,
        is: v => v instanceof Lite && (v.entityType === entityType || v.entityType.prototype instanceof entityType),
        from: s => {
            const i = s.indexOf(";");
            if (i <= 0) return undefined;
            const ctor = resolveCleanType(s.slice(0, i));
            if (ctor == null || !(ctor === entityType || ctor.prototype instanceof entityType)) return undefined;
            try { return Lite.parse(s); } catch { return undefined; }
        },
    };
}

function matcherOf(type: Ctor<unknown> | Function | TypeRef<unknown>): Matcher {
    if (typeof type === "function") {
        const temporal = TEMPORALS.get(type);
        if (temporal != null) return temporalMatcher(type, temporal);
        if (type === Decimal) return matcherOfRuntime(LiteralType.decimal);
        return { describe: type.name, is: v => v instanceof type };
    }
    return matcherOfRuntime(argRuntimeType(type as TypeRef<unknown>));
}

function matcherOfRuntime(rt: RuntimeType): Matcher {
    if (rt instanceof LiteType) {
        const inner = rt.entityType;
        if (inner instanceof ClassType) return liteMatcher(inner.constructorFunction);
    }
    if (rt instanceof ClassType) {
        const ctor = rt.constructorFunction;
        const temporal = TEMPORALS.get(ctor);
        return temporal != null ? temporalMatcher(ctor, temporal) : { describe: ctor.name, is: v => v instanceof ctor };
    }
    if (rt instanceof TemporalType) {
        const ctor = rt.kind === "date" ? Temporal.PlainDate : rt.kind === "dateTime" ? Temporal.PlainDateTime
            : rt.kind === "time" ? Temporal.PlainTime : Temporal.Duration;
        return temporalMatcher(ctor, TEMPORALS.get(ctor)!);
    }
    if (rt instanceof EnumType) {
        const e = rt.enumObject as Record<string, unknown>;
        const values = new Set(Object.keys(e).filter(k => isNaN(Number(k))).map(k => e[k]));
        return {
            describe: rt.enumName,
            is: v => values.has(v),
            from: s => Object.prototype.hasOwnProperty.call(e, s) && isNaN(Number(s)) ? e[s] : undefined,
        };
    }
    if (rt instanceof LiteralType) {
        switch (rt.typeName) {
            case "boolean": return { describe: "boolean", is: v => typeof v === "boolean" };
            case "number": return { describe: "number", is: v => typeof v === "number" };
            case "bigint": return { describe: "bigint", is: v => typeof v === "bigint" };
            case "string": return { describe: "string", is: v => typeof v === "string" };
            case "decimal": return {
                describe: "decimal",
                is: v => v instanceof Decimal,
                coerce: v => typeof v === "number" ? new Decimal(v) : undefined,
            };
        }
    }
    throw new Error(`OperationArgs: cannot look up an argument of type ${rt.constructor.name}`);
}

export class OperationArgs extends Array<unknown> {
    // map / filter / slice return a plain Array, not an OperationArgs.
    static override get [Symbol.species](): ArrayConstructor { return Array; }

    /** Wraps the given values; never `new OperationArgs(3)` (nor Array.of), which Array reads as three empty slots. */
    static wrap(values?: readonly unknown[] | null): OperationArgs {
        if (values instanceof OperationArgs) return values;
        const a = new OperationArgs();
        if (values != null) a.push(...values);
        return a;
    }

    /** The one argument of this type; throws naming the type when there is none or more than one. */
    getArg<T>(type: Ctor<T> | TypeRef<T>): T {
        const found = this.lookUp(matcherOf(type as Ctor<unknown>), true);
        return found as T;
    }

    /** The one argument of this type, or undefined; throws only when there are two. */
    tryGetArg<T>(type: Ctor<T> | TypeRef<T>): T | undefined {
        return this.lookUp(matcherOf(type as Ctor<unknown>), false) as T | undefined;
    }

    getLiteArg<T extends Entity>(type: Ctor<T>): Lite<T> {
        return this.lookUp(liteMatcher(type), true) as Lite<T>;
    }

    tryGetLiteArg<T extends Entity>(type: Ctor<T>): Lite<T> | undefined {
        return this.lookUp(liteMatcher(type), false) as Lite<T> | undefined;
    }

    private lookUp(m: Matcher, required: boolean): unknown {
        const typed = this.map((v, i) => [v, i] as const).filter(([v]) => m.is(v));
        if (typed.length > 1) throw new Error(`The operation received ${typed.length} arguments of type ${m.describe}; it takes one`);
        if (typed.length === 1) return typed[0]![0];

        const converted: [unknown, number][] = [];
        for (let i = 0; i < this.length; i++) {
            const v = this[i];
            const c = typeof v === "string" && m.from != null ? m.from(v)
                : m.coerce != null && !(v instanceof BaseEntity) ? m.coerce(v) : undefined;
            if (c !== undefined) converted.push([c, i]);
        }
        if (converted.length > 1) throw new Error(`The operation received ${converted.length} arguments that read as ${m.describe}; it takes one`);
        if (converted.length === 1) {
            const [value, index] = converted[0]!;
            this[index] = value;
            return value;
        }
        if (required) {
            const strings = this.filter(v => typeof v === "string");
            throw new Error(`The operation needs an argument of type ${m.describe}`
                + (strings.length > 0 && m.from != null ? `; none of ${strings.map(s => `'${s}'`).join(", ")} is one` : ""));
        }
        return undefined;
    }
}
