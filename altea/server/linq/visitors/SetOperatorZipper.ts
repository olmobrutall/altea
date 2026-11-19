import { Expression, ConstantExpression, CastExpression, ObjectExpression, NewExpression } from "../expressions";
import {
    ColumnExpression, ColumnDeclaration, SqlConstantExpression, IntervalExpression,
    ProjectionExpression, ChildProjectionExpression, FieldEntityArrayExpression,
    LiteReferenceExpression, type LiteReferenceTarget, FieldBinding, PrimaryKeyExpression,
    EntityExpression, EmbeddedEntityExpression, MixinEntityExpression,
    ImplementedByExpression, ImplementedByAllExpression,
    TypeEntityExpression, TypeImplementedByExpression, TypeImplementedByAllExpression,
} from "../expressions.sql";
import { Alias } from "../aliasGenerator";
import { ClassType, LiteralType, LiteType, type RuntimeType } from "../../runtimeTypes";
import type { Entity, Type } from "../../../data/entity";

/** What the zipper needs from the binder that is building the set operator. */
export interface SetOperatorHost {
    nullEntity(ctor: Type<Entity>): EntityExpression;
    idPkTypes(reference: Expression): string[];
    getIdAsType(reference: Expression, pkType: string): Expression;
    typeIdOf(referenceOrType: Expression): Expression;
    fullNominate(e: Expression): Expression;
}

export interface ZippedSetOperator {
    readonly projector: Expression;
    readonly leftColumns: ColumnDeclaration[];
    readonly rightColumns: ColumnDeclaration[];
}

// Walks the (already cleaned) projectors of the two sides of a UNION / UNION ALL / INTERSECT / EXCEPT in
// parallel, unifying their shapes and declaring, for each leaf, one column with the same name and position
// on both sides. The returned projector reads the columns of the set-operator alias, so entities and lites
// are completed afterwards, as after a GROUP BY.
export class SetOperatorZipper {
    private readonly leftColumns: ColumnDeclaration[] = [];
    private readonly rightColumns: ColumnDeclaration[] = [];
    private readonly usedNames = new Set<string>();
    private iColumn = 0;

    private constructor(
        private readonly host: SetOperatorHost,
        private readonly setAlias: Alias,
        private readonly operatorName: string,
    ) { }

    static zip(left: Expression, right: Expression, setAlias: Alias, operatorName: string, host: SetOperatorHost): ZippedSetOperator {
        const zipper = new SetOperatorZipper(host, setAlias, operatorName);
        const projector = zipper.zip(left, right);
        return { projector, leftColumns: zipper.leftColumns, rightColumns: zipper.rightColumns };
    }

    private zip(l: Expression, r: Expression): Expression {
        this.assertNotCollection(l);
        this.assertNotCollection(r);

        if (isNull(l) && isNull(r))
            return l;

        if (isNull(l))
            l = this.nullLike(r);
        else if (isNull(r))
            r = this.nullLike(l);

        if (isCastOfComposite(l) || isCastOfComposite(r))
            return this.zip(stripCast(l), stripCast(r));

        if (isEntityLike(l) || isEntityLike(r))
            return this.zipEntityLike(l, r);

        if (l instanceof LiteReferenceExpression || r instanceof LiteReferenceExpression)
            return this.zipLite(this.as(LiteReferenceExpression, l, r), this.as(LiteReferenceExpression, r, l));

        if (l instanceof EmbeddedEntityExpression || r instanceof EmbeddedEntityExpression)
            return this.zipEmbedded(this.as(EmbeddedEntityExpression, l, r), this.as(EmbeddedEntityExpression, r, l));

        if (l instanceof MixinEntityExpression || r instanceof MixinEntityExpression)
            return this.zipMixin(this.as(MixinEntityExpression, l, r), this.as(MixinEntityExpression, r, l));

        if (l instanceof PrimaryKeyExpression || r instanceof PrimaryKeyExpression)
            return new PrimaryKeyExpression(this.zipLeaf(
                this.as(PrimaryKeyExpression, l, r).value, this.as(PrimaryKeyExpression, r, l).value));

        if (isTypeExpression(l) || isTypeExpression(r)) {
            if (!isTypeExpression(l) || !isTypeExpression(r))
                throw this.shapeMismatch(l, r);
            return new TypeImplementedByAllExpression(this.zipLeaf(this.host.typeIdOf(l), this.host.typeIdOf(r)));
        }

        if (l instanceof IntervalExpression || r instanceof IntervalExpression)
            return this.zipInterval(this.as(IntervalExpression, l, r), this.as(IntervalExpression, r, l));

        if (l instanceof ObjectExpression || r instanceof ObjectExpression)
            return this.zipObject(this.as(ObjectExpression, l, r), this.as(ObjectExpression, r, l));

        if (l instanceof NewExpression || r instanceof NewExpression)
            return this.zipNew(this.as(NewExpression, l, r), this.as(NewExpression, r, l));

        return this.zipLeaf(l, r);
    }

    // ---- references -------------------------------------------------------

    private zipEntityLike(l: Expression, r: Expression): LiteReferenceTarget {
        if (!isEntityLike(l) || !isEntityLike(r))
            throw this.shapeMismatch(l, r);

        if (l instanceof ImplementedByAllExpression || r instanceof ImplementedByAllExpression) {
            const pkTypes = new Set([...this.host.idPkTypes(l), ...this.host.idPkTypes(r)]);
            const ids = new Map<string, Expression>();
            for (const pk of pkTypes)
                ids.set(pk, this.zipLeaf(this.host.getIdAsType(l, pk), this.host.getIdAsType(r, pk)));

            const typeId = this.zipLeaf(this.host.typeIdOf(l), this.host.typeIdOf(r));
            return new ImplementedByAllExpression(l.type, ids, new TypeImplementedByAllExpression(typeId));
        }

        if (l instanceof EntityExpression && r instanceof EntityExpression && l.table === r.table)
            return this.zipEntity(l, r);

        const lImps = implementationsOf(l);
        const rImps = implementationsOf(r);

        const implementations = new Map<Type<Entity>, EntityExpression>();
        for (const ctor of new Set([...lImps.keys(), ...rImps.keys()]))
            implementations.set(ctor, this.zipEntity(
                lImps.get(ctor) ?? this.host.nullEntity(ctor),
                rImps.get(ctor) ?? this.host.nullEntity(ctor)));

        const strategy = l instanceof ImplementedByExpression ? l.strategy
            : r instanceof ImplementedByExpression ? r.strategy : "Case";

        return new ImplementedByExpression(l.type, strategy, implementations);
    }

    private zipEntity(l: EntityExpression, r: EntityExpression): EntityExpression {
        const id = this.zipLeaf(l.externalId.value, r.externalId.value);
        return new EntityExpression(l.type, l.table, new PrimaryKeyExpression(id), undefined, undefined, undefined,
            l.avoidExpandOnRetrieving || r.avoidExpandOnRetrieving);
    }

    private zipLite(l: LiteReferenceExpression, r: LiteReferenceExpression): Expression {
        const reference = this.zipEntityLike(l.reference, r.reference);

        if ((l.toStr == null) !== (r.toStr == null))
            throw new Error(`The Lite models of both sides of ${this.operatorName} do not match:\n${l}\n${r}`);

        const toStr = l.toStr != null ? this.zip(l.toStr, r.toStr!) : undefined;

        return new LiteReferenceExpression(new LiteType(reference.type), reference, toStr,
            l.expandLite === r.expandLite ? l.expandLite : undefined,
            l.fieldCustomLite === r.fieldCustomLite ? l.fieldCustomLite : undefined);
    }

    // ---- embedded / mixin -------------------------------------------------

    private zipEmbedded(l: EmbeddedEntityExpression, r: EmbeddedEntityExpression): EmbeddedEntityExpression {
        if (!sameClass(l.type, r.type))
            throw new Error(`Embedded types do not match in ${this.operatorName}: ${typeName(l.type)} vs ${typeName(r.type)}`);

        const hasValue = this.zipLeaf(l.hasValue, r.hasValue);
        const bindings = l.bindings.map(b => new FieldBinding(b.fieldInfo, this.zip(b.binding, r.getBinding(b.fieldInfo))));
        const mixins = l.mixins?.map(m => this.zipMixin(m, this.mixinOf(r.mixins, m)));

        return new EmbeddedEntityExpression(l.type, hasValue, bindings, mixins);
    }

    private zipMixin(l: MixinEntityExpression, r: MixinEntityExpression): MixinEntityExpression {
        const bindings = l.bindings.map(b => new FieldBinding(b.fieldInfo, this.zip(b.binding, r.getBinding(b.fieldInfo))));
        return new MixinEntityExpression(l.type, bindings, undefined);
    }

    private mixinOf(mixins: readonly MixinEntityExpression[] | undefined, sample: MixinEntityExpression): MixinEntityExpression {
        const found = mixins?.find(m => sameClass(m.type, sample.type));
        if (found == null)
            throw new Error(`Mixin ${typeName(sample.type)} is missing on one side of ${this.operatorName}`);
        return found;
    }

    // ---- values -----------------------------------------------------------

    private zipInterval(l: IntervalExpression, r: IntervalExpression): IntervalExpression {
        const part = (lp: Expression | undefined, rp: Expression | undefined): Expression | undefined => {
            if (lp == null && rp == null)
                return undefined;
            if (lp == null || rp == null)
                throw new Error(`Interval representations do not match in ${this.operatorName}`);
            return this.zipLeaf(lp, rp);
        };

        return new IntervalExpression(l.boundType, part(l.min, r.min), part(l.max, r.max), part(l.postgresRange, r.postgresRange));
    }

    private zipObject(l: ObjectExpression, r: ObjectExpression): ObjectExpression {
        const lKeys = Object.keys(l.properties);
        const rKeys = new Set(Object.keys(r.properties));

        if (l.ctor !== r.ctor || lKeys.length !== rKeys.size || lKeys.some(k => !rKeys.has(k)))
            throw new Error(`Both sides of ${this.operatorName} should have the same members:\n${l}\n${r}`);

        const properties: Record<string, Expression> = {};
        for (const key of lKeys)
            properties[key] = this.zip(l.properties[key], r.properties[key]);

        return new ObjectExpression(properties, l.ctor);
    }

    private zipNew(l: NewExpression, r: NewExpression): NewExpression {
        if (l.constructorFunction !== r.constructorFunction || l.args.length !== r.args.length)
            throw new Error(`Both sides of ${this.operatorName} should use the same constructor: ${l} vs ${r}`);

        return new NewExpression(l.constructorFunction, l.args.map((a, i) => this.zip(a, r.args[i])));
    }

    private zipLeaf(l: Expression, r: Expression): Expression {
        if (isNull(l) && isNull(r))
            return l;

        this.assertNotCollection(l);
        this.assertNotCollection(r);

        const type = isNullType(l.type) ? r.type : l.type;

        if (!isNullType(l.type) && !isNullType(r.type)
            && l.type instanceof LiteralType && r.type instanceof LiteralType && l.type.typeName !== r.type.typeName)
            throw new Error(`Column types do not match in ${this.operatorName}: ${l.type.typeName} vs ${r.type.typeName}`);

        const name = this.nextName(columnNameOf(l) ?? columnNameOf(r));

        this.leftColumns.push(new ColumnDeclaration(name, this.host.fullNominate(l)));
        this.rightColumns.push(new ColumnDeclaration(name, this.host.fullNominate(r)));

        return new ColumnExpression(type, this.setAlias, name);
    }

    private nextName(suggested: string | undefined): string {
        let name = suggested ?? "c" + (this.iColumn++);
        const base = name;
        for (let suffix = 1; this.usedNames.has(name.toLowerCase()); suffix++)
            name = base + suffix;
        this.usedNames.add(name.toLowerCase());
        return name;
    }

    // ---- helpers ----------------------------------------------------------

    private as<T extends Expression>(ctor: abstract new (...args: never[]) => T, e: Expression, other: Expression): T {
        if (e instanceof ctor)
            return e;
        throw this.shapeMismatch(e, other);
    }

    private shapeMismatch(e: Expression, other: Expression): Error {
        return new Error(`Both sides of ${this.operatorName} should have the same shape. Unable to combine:\n${e}\nwith\n${other}`);
    }

    private assertNotCollection(e: Expression): void {
        if (e instanceof ProjectionExpression || e instanceof ChildProjectionExpression || e instanceof FieldEntityArrayExpression)
            throw new Error(`Collections are not supported in the projections of ${this.operatorName}: ${e}`);
    }

    private nullLike(e: Expression): Expression {
        const nul = (): Expression => new SqlConstantExpression(null, LiteralType.null);

        if (e instanceof EntityExpression)
            return this.host.nullEntity(ctorOf(e.type));
        if (e instanceof ImplementedByExpression) {
            const implementations = new Map<Type<Entity>, EntityExpression>();
            for (const ctor of e.implementations.keys())
                implementations.set(ctor, this.host.nullEntity(ctor));
            return new ImplementedByExpression(e.type, e.strategy, implementations);
        }
        if (e instanceof ImplementedByAllExpression)
            return new ImplementedByAllExpression(e.type,
                new Map([...e.ids.keys()].map(pk => [pk, nul()])), new TypeImplementedByAllExpression(nul()));
        if (e instanceof LiteReferenceExpression)
            return new LiteReferenceExpression(e.type, this.nullLike(e.reference) as LiteReferenceTarget,
                e.toStr == null ? undefined : this.nullLike(e.toStr), e.expandLite, e.fieldCustomLite);
        if (e instanceof EmbeddedEntityExpression)
            return new EmbeddedEntityExpression(e.type, new SqlConstantExpression(false, LiteralType.boolean),
                e.bindings.map(b => new FieldBinding(b.fieldInfo, this.nullLike(b.binding))),
                e.mixins?.map(m => this.nullLike(m) as MixinEntityExpression));
        if (e instanceof MixinEntityExpression)
            return new MixinEntityExpression(e.type, e.bindings.map(b => new FieldBinding(b.fieldInfo, this.nullLike(b.binding))), undefined);
        if (e instanceof PrimaryKeyExpression)
            return new PrimaryKeyExpression(nul());
        if (isTypeExpression(e))
            return new TypeImplementedByAllExpression(nul());
        if (e instanceof ObjectExpression || e instanceof NewExpression)
            throw new Error(`Unable to combine null with ${e} in ${this.operatorName}`);
        return nul();
    }
}

function isNull(e: Expression): boolean {
    if (e instanceof CastExpression)
        return isNull(e.expression);
    return (e instanceof ConstantExpression || e instanceof SqlConstantExpression) && e.value == null;
}

function isNullType(type: RuntimeType): boolean {
    return type instanceof LiteralType && type.typeName === "null";
}

function isEntityLike(e: Expression): e is LiteReferenceTarget {
    return e instanceof EntityExpression || e instanceof ImplementedByExpression || e instanceof ImplementedByAllExpression;
}

function isTypeExpression(e: Expression): boolean {
    return e instanceof TypeEntityExpression || e instanceof TypeImplementedByExpression || e instanceof TypeImplementedByAllExpression;
}

function isComposite(e: Expression): boolean {
    return isEntityLike(e) || isTypeExpression(e) || e instanceof LiteReferenceExpression
        || e instanceof EmbeddedEntityExpression || e instanceof MixinEntityExpression
        || e instanceof PrimaryKeyExpression || e instanceof IntervalExpression;
}

function isCastOfComposite(e: Expression): boolean {
    return e instanceof CastExpression && (isComposite(e.expression) || isCastOfComposite(e.expression));
}

function stripCast(e: Expression): Expression {
    return isCastOfComposite(e) ? stripCast((e as CastExpression).expression) : e;
}

function implementationsOf(e: EntityExpression | ImplementedByExpression | ImplementedByAllExpression): ReadonlyMap<Type<Entity>, EntityExpression> {
    if (e instanceof ImplementedByExpression)
        return e.implementations;
    if (e instanceof EntityExpression)
        return new Map([[ctorOf(e.type), e]]);
    throw new Error("Unexpected " + e);
}

function ctorOf(type: RuntimeType): Type<Entity> {
    if (type instanceof ClassType)
        return type.constructorFunction as Type<Entity>;
    throw new Error("Expected a ClassType for an entity reference");
}

function sameClass(a: RuntimeType, b: RuntimeType): boolean {
    return a instanceof ClassType && b instanceof ClassType && a.constructorFunction === b.constructorFunction;
}

function typeName(type: RuntimeType): string {
    return type instanceof ClassType ? type.constructorFunction.name : String(type);
}

function columnNameOf(e: Expression): string | undefined {
    while (e instanceof CastExpression)
        e = e.expression;
    return e instanceof ColumnExpression ? e.name : undefined;
}
