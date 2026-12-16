// Type descriptors: a phantom TypeScript type plus the RuntimeType it stands for. One vocabulary for
// everything the server DESCRIBES — an endpoint's request and response (webApi, and the OpenAPI schemas
// derived from it) and the extra arguments an operation accepts (graph options' `args`, shipped to
// generic clients through /api/reflection/typeInfos). Moved out of webApi.ts, which re-exports it.
//
// (De)serialization is NOT here — the WebBuilder always uses altea's Serializer. The `runtimeType` is
// altea's canonical type (the same ClassType / ArrayType / LiteType / … used by PropertyRoute and the
// query binder). `undefined` for CustomType (an arbitrary TS type with no runtime representation).

import { BaseEntity, EmbeddedEntity, type Entity } from "../data/entity";
import type { Lite } from "../data/lite";
import type { Temporal, Decimal } from "../data/basics";
import { cleanTypeName, enumNameOf } from "../data/registration";
import type { TypeReferenceJson } from "../data/typeInfos";
import {
    RuntimeType, ClassType, ArrayType, LiteType, LiteralType, TemporalType, EnumType,
} from "./runtimeTypes";

/** A class reference (abstract-tolerant, so `Entity` / `BaseEntity` bases are accepted). */
export type Ctor<T> = abstract new (...args: any[]) => T;

export interface TypeRef<T> {
    readonly __t?: T; // phantom, carries T for inference/typing
    readonly runtimeType?: RuntimeType;
}

/** A descriptor is either a bare class or a TypeRef. */
export type Ref<T> = TypeRef<T> | Ctor<T>;
export type RefType<R> = R extends TypeRef<infer T> ? T : R extends Ctor<infer T> ? T : never;

function entityRef<T extends BaseEntity>(ctor: Ctor<T>): TypeRef<T> {
    return { runtimeType: new ClassType(ctor) };
}

/** A JSON graph is an ENTITY payload if described by a bare class; otherwise it's the given TypeRef. */
export function resolveRef<T>(ref: Ref<T>): TypeRef<T> {
    return typeof ref === "function"
        ? (entityRef(ref as Ctor<BaseEntity>) as TypeRef<T>)
        : ref;
}

// ---- Type-ref constructors -------------------------------------------------------------------

export function ArrayOf<T extends BaseEntity>(ctor: Ctor<T>): TypeRef<T[]> {
    return { runtimeType: new ArrayType(new ClassType(ctor)) };
}

export function LiteOf<T extends Entity>(ctor: Ctor<T>): TypeRef<Lite<T>> {
    return { runtimeType: new LiteType(new ClassType(ctor)) };
}

type PrimitiveName = "bool" | "number" | "string" | "decimal";
type PrimitiveType<K extends PrimitiveName> =
    K extends "bool" ? boolean : K extends "number" ? number : K extends "decimal" ? Decimal : string;

export function Primitive<K extends PrimitiveName>(kind: K): TypeRef<PrimitiveType<K>> {
    const rt = kind === "bool" ? LiteralType.boolean
        : kind === "number" ? LiteralType.number
        : kind === "decimal" ? LiteralType.decimal
        : LiteralType.string;
    return { runtimeType: rt };
}

type TemporalName = "PlainDate" | "PlainDateTime" | "PlainTime" | "Duration";
type TemporalOfType<K extends TemporalName> =
    K extends "PlainDate" ? Temporal.PlainDate : K extends "PlainDateTime" ? Temporal.PlainDateTime
    : K extends "PlainTime" ? Temporal.PlainTime : Temporal.Duration;

/** A date, date-time, time or duration — the most common simple operation argument. */
export function TemporalOf<K extends TemporalName>(kind: K): TypeRef<TemporalOfType<K>> {
    const k = kind === "PlainDate" ? "date" : kind === "PlainDateTime" ? "dateTime" : kind === "PlainTime" ? "time" : "duration";
    return { runtimeType: new TemporalType(k) };
}

/** A member of a registered enum (an argument is sent by member name). */
export function EnumOf<E extends object>(enumObject: E): TypeRef<E[keyof E]> {
    const name = enumNameOf(enumObject);
    if (name == null)
        throw new Error("EnumOf: the enum is not registered (registerEnum)");
    return { runtimeType: new EnumType(enumObject, name) };
}

/** Any other type: compiles + round-trips via the Serializer, but has no RuntimeType (no swagger). */
export function CustomType<T>(): TypeRef<T> {
    return {};
}

/**
 * What an operation's `args` may declare: a bare class (a ModelEntity, the common case) or a TypeRef
 * that HAS a runtime type. `CustomType` has none, so it cannot be described and is refused at start-up.
 */
export type ArgRef = Ctor<BaseEntity> | TypeRef<unknown>;

/** The RuntimeType of an argument declaration, or throws for one that has none (a CustomType). */
export function argRuntimeType(ref: ArgRef): RuntimeType {
    const rt = resolveRef(ref as Ref<unknown>).runtimeType;
    if (rt == null)
        throw new Error("An operation argument needs a describable type: CustomType has no RuntimeType");
    return rt;
}

// ---- RuntimeType → wire --------------------------------------------------------------------------

/** The `TypeReferenceJson` a generic client reads (data/typeInfos), for a RuntimeType. */
export function runtimeTypeToJson(rt: RuntimeType): TypeReferenceJson {
    if (rt instanceof ArrayType) return { ...runtimeTypeToJson(rt.elementType), isCollection: true };
    if (rt instanceof LiteType) return { ...runtimeTypeToJson(rt.entityType), isLite: true };
    if (rt instanceof ClassType) {
        const ctor = rt.constructorFunction as Ctor<BaseEntity>;
        const out: TypeReferenceJson = { name: cleanTypeName(ctor as never) };
        if (ctor.prototype instanceof EmbeddedEntity) out.isEmbedded = true;
        return out;
    }
    if (rt instanceof EnumType) return { name: rt.enumName, isEnum: true };
    if (rt instanceof TemporalType)
        return { name: rt.kind === "date" ? "PlainDate" : rt.kind === "dateTime" ? "PlainDateTime" : rt.kind === "time" ? "PlainTime" : "Duration" };
    if (rt instanceof LiteralType)
        return { name: { boolean: "Boolean", number: "Number", decimal: "Decimal", bigint: "BigInt", string: "String", null: "Null" }[rt.typeName] };
    return { name: rt.constructor.name };
}
