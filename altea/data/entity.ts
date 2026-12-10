
import { Lite, LiteImp, getCustomLiteConstructor, getCustomLiteConstructorFor } from './lite';
import type { CustomLiteClass } from './lite';
import type { TsVector } from './tsVector';
import { column, serialize, quoted } from './decorators';
import { Localization } from './utils/localization';
import { getLambdaMembers } from './lambdaMembers';
import type { MemberType } from './lambdaMembers';
import type { Quoted } from 'quote-transformer/quoted';

// Type-only surface for the TYPE-level display names inside a query lambda: `f.constructor.niceName()`
// and `getType().niceName()` receive a runtime-type value typed as `Function` (Type<T>), so this makes
// the call type-check — as it does for framework code that holds a type as a bare `Function`. The RUNTIME
// methods are the `BaseEntity` statics below — inherited by every entity constructor, so nothing is
// assigned to `Function.prototype`; the LINQ provider lowers `niceName()` by name (server/linq).
// (The sibling `.toTypeEntity()` surface is declared the same way in server/typeLogic.) Kept in the
// entities layer because BaseEntity.toString's `@quoted` body calls it.
//
// Only the no-argument, type-level names live here. `nicePropertyName` does NOT: it needs the entity type
// to check its lambda, so widening every Function with it would erase exactly the check that makes it
// worth having.
declare global {
    interface Function {
        niceName(): string;
        nicePluralName(): string;
        gender(): string | undefined;
        newNiceName(): string;
    }
}
import { reflect, getTypeInfo, registerIsPersistedEntity, getOrCreateTypeInfo, getOwnFieldInfo } from './reflection';
import { MixinDeclarations } from './mixinDeclarations';
import { cleanTypeName, resolveCleanType } from './registration';
import { isGraphModified, isModifiedSelf } from './changes';

export type PrimaryKey = string | number;

// A reference to an entity type: the constructor itself, used as a runtime handle you can query,
// register, cache and (where it is a concrete row type) instantiate. Closed generic entity types like
// EnumEntity<Sex> are real constructors too — see EnumEntity.typeFor, which returns a cached per-enum
// subclass carrying its enum as a static `boundEnum`. (Formerly a `(new()=>T) | GenericType<T>` union;
// the GenericType data-descriptor form was removed.)
//
// ABSTRACT-TOLERANT on purpose. There used to be a second handle, `EntityType<T>`, precisely because
// this one was `new () => T`: an operation or a rule may be attached to an ABSTRACT base (CustomerEntity,
// AwardEntity) and inherited by its concrete implementations, which `new () => T` shuts out. Two handles
// for one concept meant every signature had to pick a side, so there is now one — and the handful of
// places that genuinely INSTANTIATE (the Retriever building a row, symbol seeding) say so by calling
// `newInstance`, which is where the concrete-type assumption is asserted instead of being smuggled into
// every signature.
/**
 * The ONE entity-type handle: a CONSTRUCTOR, abstract-tolerant so a base like `CustomerEntity` is a valid
 * handle (see CLAUDE.md). `prototype` is spelled out because the construct signature alone does not carry
 * one — property access falls back to the apparent type `Function`, whose `prototype` is `any`, so
 * `type.prototype.foo = …` compiled unchecked and a typo in a stamped member name was silent. Naming it
 * `T` makes every prototype write check against the type's declared members, which is what the modules
 * that stamp a `withQuoted` expression onto a type rely on.
 */
export type Type<T extends BaseEntity> = (abstract new (...args: any[]) => T) & { prototype: T };

/** What a model decorator can be put on: an entity, embedded, mixin or model, or a {@link View}. */
export type Decoratable = BaseEntity | View;

/** The class of a {@link Decoratable} — {@link Type} for an entity, and the same shape for a view. */
export type DecoratableType<T extends Decoratable> = (abstract new (...args: any[]) => T) & { prototype: T };

/**
 * A FIELD decorator. Legacy decorators hand a field one the PROTOTYPE (typed as the instance, `T`) and the
 * member's name, plus the property descriptor for an `accessor` / getter. Typing `target` as `T` is what
 * makes `@validate<OrderEntity>` on another class's field a compile error, and what lets
 * `OrderEntity.decorateField(o => o.shipName, …)` check the decorator against the type.
 *
 * A decorator that does not care about the class keeps the default and is accepted on any field: a
 * parameter is checked contravariantly, so a `FieldDecorator<BaseEntity>` is a `FieldDecorator<OrderEntity>`.
 */
export type FieldDecorator<T extends Decoratable = Decoratable> =
    (target: T, propertyKey: string | symbol, descriptor?: PropertyDescriptor) => void;

/** A CLASS decorator: legacy decorators hand it the class itself, so `target` is the type, not an instance. */
export type TypeDecorator<T extends Decoratable = Decoratable> = (target: DecoratableType<T>) => void;

/** A decorator that goes on a field or on the class (`@validate`, `@isReadOnly`, `@niceName`). */
export type FieldOrTypeDecorator<T extends Decoratable = Decoratable> = FieldDecorator<T> & TypeDecorator<T>;

// Instantiate a `Type<T>`. Every type the ENGINE news up is a concrete row / embedded type — the schema
// only builds tables for those — so this is the one place the narrowing is written down.
export function newInstance<T extends BaseEntity>(type: Type<T>): T {
    return new (type as new () => T)();
}

export type InitValues<T> = Partial<{
    [K in keyof T as T[K] extends Function ? never : K]: T[K]
}>;

export type EntitySnapshot = Record<string, unknown>;

export abstract class BaseEntity {
    // Signum's GetType(): the instance's own class, typed as such — what `this.constructor` is at runtime but
    // TypeScript types as a bare Function. Translatable in a query (server/index.ts lowers it to `constructor`).
    getType(): Type<this> {
        return this.constructor as Type<this>;
    }

    // The clean baseline used for snapshot-based change tracking: the normalized
    // row image taken on load / after save. Three states (see ./changes.isModifiedSelf):
    //   - a projection (Record) → diff the live values against it;
    //   - `true`      → known-modified with no baseline: a freshly created entity, or one
    //                   deserialized with `modified: true` and no resolved original;
    //   - `undefined` → known-clean with no baseline: an entity deserialized WITHOUT the
    //                   `modified` flag (the JSON codec's client-receive path).
    // Defaults to `true`, so a freshly constructed entity is modified (needs saving) —
    // exactly as before this sentinel existed. Maintained by ./changes (cleanModified)
    // and the JSON codec (entities/serializer); @column(false) so it is never treated as a column,
    // @serialize(false) so it never rides the wire (it is the baseline, rebuilt on each end).
    @column(false) @serialize(false) _snapshot?: EntitySnapshot | true = true;

    mixin<M extends BaseEntity>(mixinClass: Type<M>): M {
        // altea inlines a mixin's fields onto the owner, so `mixin()` is just a typed cast —
        // but assert the mixin is actually declared on this entity (Signum's MixinDeclarations
        // guard, mirrored by the query binder's `entity.mixin(X)` check). Without it a typo or
        // an undeclared mixin would silently return `this` and read/write phantom fields.
        const declared = MixinDeclarations.getMixins(this.getType());
        if (!declared.some(m => m === mixinClass))
            throw new Error(`Mixin '${mixinClass.name}' is not declared on '${this.constructor.name}'`);
        return this as unknown as M;
    }

    /**
     * True if this modifiable — or anything in its object graph — has changed
     * since its snapshot baseline (Signum's graph-`Modified` / `HasChanges`).
     * Computed by diffing live values against {@link _snapshot}; no setter or
     * Proxy bookkeeping is involved.
     */
    isDirty(): boolean {
        return isGraphModified(this);
    }

    /** True if *this* modifiable's own fields differ from its snapshot (Signum's `SelfModified`). */
    isModifiedSelf(): boolean {
        return isModifiedSelf(this);
    }

    // Factory: `Order.create({ amount: 42 })` instead of `new Order().init(...)`.
    // The explicit `this` parameter binds to the concrete subclass constructor, so the result is typed
    // as that subclass (and abstract bases can't call it — which is why this says `new () => T` and not
    // `Type<T>`: the handle is abstract-tolerant, a factory cannot be).
    // `InitValues` excludes method-typed properties from the accepted shape.
    static create<T extends BaseEntity>(this: new () => T, values: InitValues<T>): T {
        const instance = new this();
        // Seed the mixin fields with their defaults. altea's `mixin()` returns `this`, so mixin
        // fields live flat on the entity but aren't declared on it — their initializers
        // (e.g. CorruptMixin.corrupt = false) would otherwise never run. Values override.
        applyMixinDefaults(instance, this);
        Object.assign(instance, values);
        return instance;
    }

    static createMany<T extends BaseEntity>(this: Type<T>, valuesArray: InitValues<T>[]): T[] {
        return valuesArray.map(values => (this as any).create(values) as T);
    }

    // --- Static "Type<T>-object" API (Signum's Type<T>) ---
    // altea has real entity classes, so a class doubles as Signum's Type descriptor: ported
    // React client code calls OrderEntity.typeName / .niceName() / .nicePluralName() directly
    // instead of holding a separate `new Type("Order")` object. `this` binds to the concrete
    // subclass constructor — so `niceName` is the single implementation, inherited by every
    // entity constructor. A query lambda's `f.constructor.niceName()` / `getType().niceName()`
    // resolves to THIS static at runtime (via that inheritance); the global `Function` type
    // augmentation below only makes those call sites type-check (see its comment).
    // `token()` is NOT here: it needs QueryTokenString, which is client-only, so it is declared and
    // installed by `client/EntityTypeApi` (a `declare module` plus an Object.assign onto BaseEntity).
    // That makes it available only once something has imported that module — `client/Finder` does, with a
    // side-effect import, which is why it is there for any client code that has reached a Finder.
    static get typeName(): string { return cleanTypeName(this); }
    static niceName(this: Function): string { return Localization.Internal.typeNiceName(this.name); }
    static nicePluralName(this: Function): string { return Localization.Internal.typeNicePluralName(this.name); }
    /** Grammatical gender of the type (Signum's Type gender) — undefined for genderless cultures. */
    static gender(this: Function): string | undefined { return Localization.Internal.typeNiceGender(this.name); }
    /** Display name of a new (unsaved) instance (Signum's `Type.NewNiceName()`). */
    static newNiceName(this: Function): string { return Localization.Internal.typeNewNiceName(this.name); }
    /** `3 Orders` / `1 Order` (Signum's `Type.niceCount(count)`). */
    static niceCount(this: Function, count: number): string {
        return count + " " + (count == 1 ? Localization.Internal.typeNiceName(this.name) : Localization.Internal.typeNicePluralName(this.name));
    }

    /**
     * Display name of one of this type's properties (Signum's `Type.NicePropertyName(a => a.X)`):
     * `OrderEntity.nicePropertyName(a => a.orderNumber)`, `AddressEmbedded.nicePropertyName(a => a.city)`.
     *
     * Navigates embeddeds and mixins, and resolves the label under the type that DECLARES the last step —
     * `OrderEntity.nicePropertyName(a => a.shipAddress.city)` answers with `AddressEmbedded`'s label for
     * `city`, the same one the line inside the address renders. A label is keyed by (declaring type,
     * member); only an authorization RULE is keyed by the owner-rooted route (see TypeMetadata.routes).
     *
     * Two constraints, both inherent to the quote-transformer:
     *  - the LAMBDA overload requires an INLINE lambda; the transformer only emits the `__quoted`
     *    expression tree for a lambda written at a `Quoted<...>`-typed parameter, and there is no
     *    toString() fallback (see data/lambdaMembers), so a stored function reference throws.
     *  - the transformer does NOT rewrite lambdas in JSX ATTRIBUTE positions. Inside JSX, pass the route
     *    as a STRING (the second overload) — `OrderEntity.nicePropertyName("orderNumber")`.
     * The lambda overload is declared FIRST so it wins contextual typing for the inline form (a
     * string-first ordering makes `a` implicitly `any` and silently defeats the member check).
     */
    static nicePropertyName<T extends BaseEntity>(this: Type<T>, property: Quoted<(val: T) => any>): string;
    static nicePropertyName(this: Function, property: string): string;
    static nicePropertyName(this: Function, property: Quoted<(val: any) => any> | string): string {
        const members = typeof property === "string"
            ? property.split(/[.\/]/).filter(s => s !== "").map(s => /^\[.*\]$/.test(s)
                ? { name: s.slice(1, -1), type: "Mixin" as const } : { name: s, type: "Member" as const })
            : getLambdaMembers(property);

        // Walk to the type that DECLARES the last step, because that is where its label lives. A single
        // member — every caller in the workspace — resolves on the first iteration without touching the
        // walk at all.
        let ctor: Function | undefined = this;
        for (let i = 0; i < members.length - 1 && ctor != null; i++)
            ctor = stepInto(ctor, members[i]);

        const last = members[members.length - 1];
        return ctor == null || last == null
            ? Localization.Internal.niceMemberName(last?.name ?? "")
            : Localization.Internal.memberNiceName(ctor.name, last.name);
    }

    /**
     * Applies field decorators from OUTSIDE the class — Signum's `OverrideAttributes`: an application widening
     * a framework field's implementations, a legacy column name, or a rule only the server can check.
     *
     *     ExceptionEntity.decorateField(e => e.user, implementedBy(() => [UserEntity]));
     *     CourseDetailsEmbedded.decorateField(c => c.startDate, validate<CourseDetailsEmbedded>(async e => …));
     *
     * The field is named by a selector, so the compiler checks it and a rename follows it; the lambda must
     * be written INLINE (the quote transformer stamps it there) and read exactly one member of the type
     * itself. A path (`e => e.address.city`) would change an embedded other owners share, so it is refused:
     * call it on the embedded. A mixin's field is decorated on the mixin.
     *
     * Each decorator is checked against `T`: one typed for another class does not compile. They apply in
     * the order given. It only changes reflection, so it works the same on the client and the server; a
     * schema decorator (`implementedBy`, `legacyColumnName`) has to run before the server builds its schema.
     *
     * It changes the field of THIS type only: a subclass's TypeInfo starts as a shallow copy of its base's, so an
     * inherited field is copied first (`getOwnFieldInfo`) — decorating `ToolbarMenuEntity_Element.content` leaves
     * its siblings alone, while decorating the declaring base still reaches every subclass that shares its field.
     */
    static decorateField<T extends BaseEntity>(this: Type<T>, selector: Quoted<(entity: T) => unknown>, ...decorators: FieldDecorator<NoInfer<T>>[]): void {
        const members = getLambdaMembers(selector);
        const member = members.length === 1 ? members[0] : undefined;
        if (member == null || member.type !== "Member")
            throw new Error(`${this.name}.decorateField: the selector must read one member of the type itself (e => e.name), not a path or a mixin; decorate the embedded or the mixin instead.`);

        getOwnFieldInfo(getOrCreateTypeInfo(this), member.name);
        const prototype = this.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(prototype, member.name);
        for (const decorator of decorators)
            decorator(prototype, member.name, descriptor);
    }

    /**
     * Applies class decorators from OUTSIDE the class (`FileEntity.decorateType(primaryKey("uuid"))`), checked
     * against `T` as {@link decorateField} checks a field's. They apply in the order given.
     */
    static decorateType<T extends BaseEntity>(this: Type<T>, ...decorators: TypeDecorator<NoInfer<T>>[]): void {
        for (const decorator of decorators)
            decorator(this);
    }

    // Resolve a clean type name (the $type / URL discriminator) to its Type, checking it inherits
    // from the class this is called on: `Entity.resolveType("Order")` -> Type<OrderEntity> typed as
    // Type<Entity>; `ModelEntity.resolveType(...)` restricts to models; `BaseEntity.resolveType(...)`
    // accepts anything reflected. Throws if unregistered or of the wrong branch.
    static resolveType<C extends abstract new (...args: any[]) => BaseEntity>(this: C, cleanName: string): C & Type<InstanceType<C>> {
        const ctor = resolveCleanType(cleanName);
        if (ctor == null)
            throw new Error(`Type '${cleanName}' is not registered`);
        const base = this;
        if (ctor !== base && !(ctor.prototype instanceof base))
            throw new Error(`Type '${cleanName}' does not inherit from '${base.name}'`);
        // Return the resolved constructor typed as `this & Type<T>`: the RECEIVER's own static surface
        // (so `Entity.resolveType` carries parseId/newLite, `ModelEntity.resolveType` the model statics —
        // it works for models too) intersected with a constructible `Type<InstanceType<C>>`. `C` captures
        // the receiver constructor because `this` can't also bind the instance type for `Type<T>`. The
        // runtime check above already enforces that the result actually inherits from `this`.
        return ctor as C & Type<InstanceType<C>>;
    }
}

// Base for raw database views (Signum's IView) and, more generally, any reflected class
// that a query projection constructs directly via `create` (e.g. the sync DiffTable /
// DiffColumn model). Like Entity it exposes a static `create(values)` factory; the query
// projector recognises `View.create({ … })` and materialises a real instance per row
// (instead of a plain object literal). No id/ticks/change-tracking — a view/DTO is not a
// persisted entity.
export abstract class View {
    // Runtime factory the query projector calls per row for `Ctor.create({ … })`. Loosely
    // typed (`values: any`) so subclasses can override with their own value shape — e.g.
    // DiffTable.create takes a columns *array* and indexes it. Typed helpers on concrete
    // subclasses (or a plain `new`) give call-site safety where it matters.
    static create(values: any): any {
        return Object.assign(new (this as unknown as ViewType<View>)(), values);
    }
}

// A reference to a view type (Signum's `Type` for an `IView`): a constructor for a {@link View}
// subclass. The view analogue of {@link Type} — used where an API takes a view rather than an
// entity (e.g. Administrator.createTemporaryTable / SqlBuilder.createTableSql over a temp-table
// view). A view has no closed-generic form, so this is just the constructor.
export type ViewType<T extends View = View> = new () => T;

@reflect
export abstract class Entity extends BaseEntity {
    id: PrimaryKey;
    // Signum's `Entity.IsNew`: true for a freshly constructed entity, cleared to false once it
    // is retrieved (Retriever.getOrCreate / TypeLogic) or saved (Saver). Authoritative — the
    // Saver keys insert-vs-update on it, and the default toString() branches on it.
    // @column(false) so it is never a column / never enters change tracking; @serialize(false)
    // so it stays off the wire (it is derived from id == null on each end).
    @column(false) @serialize(false) isNew: boolean = true;
    // The optimistic-concurrency stamp (Signum's `long Ticks`): 0 on insert, +1 per save. Named rowVersion,
    // not version, so an entity is free to have a `version` of its own. In legacy mode it
    // is Signum's .NET DateTime tick count (~6.4e17), which is why it is a bigint — a number would round it
    // and every UPDATE guard would miss. A string on the wire.
    rowVersion: bigint;

    /**
     * Builds a {@link Lite} pointing to this entity. Uses the
     * {@link registerCustomLite | registered} custom-lite constructor for this
     * entity type to attach model data, falling back to a plain {@link LiteImp}.
     *
     * @param fat when `true` (a.k.a. `toLiteFat()`), embeds the full entity so
     * `lite.entity` / `lite.entityOrNull` resolve without a round-trip. Needed
     * for new (unsaved) entities and for LINQ navigation through the lite.
     */
    /**
     * Builds a thin {@link Lite} from just an id (Signum's `Lite.Create<T>(id)`) — used when you
     * hold a foreign-key value but not the entity, e.g. bulk loaders: `EmployeeEntity.newLite(id, "")`.
     */
    static newLite<T extends Entity>(this: Type<T>, id: PrimaryKey, toStr = ""): Lite<T> {
        return new LiteImp<T>(id, this, toStr);
    }

    /**
     * Coerce a raw id string (a route/query param, or the id half of a "Type;id" lite key) to this
     * type's primary-key JS form — Signum's `PrimaryKey.Parse(id, type)`. A uuid/string PK keeps the
     * string; an int/long PK parses a numeric-looking id to a number (else keeps the string). The PK
     * kind is read from reflection (the `id` field's `@primaryKey`, default int), so this runs on BOTH
     * tiers — no schema / Connector needed. Call on a concrete type: `RoleEntity.parseId("5")`.
     */
    static parseId<T extends Entity>(this: abstract new (...args: any[]) => T, id: string): PrimaryKey {
        const pk = getTypeInfo(this)?.fields['id']?.columnOptions?.primaryKey ?? 'int';
        if (pk === 'uuid' || pk === 'uuid7')
            return id;
        return /^-?\d+$/.test(id) ? Number(id) : id;
    }

    toLite(fat?: boolean): Lite<this>;
    toLite(model: string): Lite<this>;
    toLite(fat: boolean | string = false): Lite<this> {
        if (!fat && this.id == null)
            throw new Error('toLite() is not allowed for new entities (no id yet), use toLiteFat() instead');

        const type = this.getType();
        const constructor = getCustomLiteConstructor(type);
        const lite = constructor != null
            ? constructor(this)
            : new LiteImp<this>(this.id, type, this.toString());

        if (fat)
            lite.setEntity(this);

        return lite;
    }

    /**
     * Null-safe identity comparison against another entity or a lite of the same
     * type (mirrors Signum's `Entity.Is` / `Lite.Is`). New entities (no id) are
     * compared by reference. In a quoted query the binder lowers `.is(...)` to an
     * id comparison (SmartEqualizer); this body is the in-memory fallback.
     */
    /**
     * Builds a {@link Lite} using a *specific* registered custom lite class, rather than the
     * type's default (what {@link toLite} uses). The class must have been registered for this
     * entity type via {@link registerCustomLite} — its `fromEntity` builder is what runs here.
     * `fat` embeds the full entity, exactly like {@link toLite}.
     */
    // The entity's full-text tsvector column (Signum's Entity.GetTsVectorColumn), for use inside a
    // query: `note.getTsVectorColumn().matches("hello".toTsQuery())`. Requires the entity to carry a
    // @fullTextIndex on Postgres (the generated tsvector column). Query-only — the LINQ provider
    // lowers it to the column reference; there is nothing to compute in memory, so this throws.
    getTsVectorColumn(): TsVector {
        throw new Error("getTsVectorColumn() is only supported inside a database query");
    }

    toCustomLite(liteClass: CustomLiteClass, fat = false): Lite<this> {
        if (!fat && this.id == null)
            throw new Error('toCustomLite() is not allowed for new entities (no id yet), use toCustomLite(class, true) instead');

        const type = this.getType();
        const constructor = getCustomLiteConstructorFor(type, liteClass);
        if (constructor == null)
            throw new Error(`No custom lite '${(liteClass as { name?: string }).name ?? '?'}' is registered for '${this.constructor.name}'`);

        const lite = constructor(this);
        if (fat)
            lite.setEntity(this);
        return lite;
    }

    is(other: Entity | Lite<Entity> | null | undefined): boolean {
        if (other == null)
            return false;

        const otherType = other instanceof Entity ? (other.getType()) : other.entityType;
        if ((this.getType()) !== otherType)
            return false;

        if (this.id != null || other.id != null)
            return this.id === other.id;

        const otherEntity = other instanceof Entity ? other : other.entityOrNull;
        return (this as Entity) === otherEntity;
    }

    /**
     * Default display string (Signum's `Entity.ToString()` → `BaseToString()`):
     * a new entity shows its type's "New …" name; a persisted one shows the type's
     * nice name plus its id. It is `@quoted` so a subclass that does NOT override
     * `toString()` inherits a *translatable* default — the query provider expands it
     * inline rather than needing a stored `ToStr` column. A subclass with its own
     * (non-`@quoted`) `toString()` gets a `ToStr` column instead.
     */
    @quoted
    toString(): string {
        return this.isNew ? "New " + this.getType().niceName() : this.getType().niceName() + " " + this.id.toString();
    }

    /**
     * Runtime-type test on an *entity* reference: `AlbumEntity.isInstance(x)` is the
     * static-method form of `x instanceof AlbumEntity`, and a TypeScript type guard —
     * `x` narrows to the instance type of the class it is called on (the polymorphic
     * `this` constructor parameter captures that type). In a query the provider lowers
     * it to a reference type-test (SmartEqualizer.entityIsInstance): for a concrete/IB
     * reference an id-not-null guard, for an @implementedByAll reference a type-column
     * comparison.
     */
    static isInstance<T extends Entity>(this: abstract new (...args: any[]) => T, entity: Entity | null | undefined): entity is T {
        return entity instanceof this;
    }

    /**
     * Runtime-type test on a *lite*: `AlbumEntity.isLite(l)` is the Signum
     * `l is Lite<AlbumEntity>`, and a TypeScript type guard narrowing `l` to
     * `Lite<AlbumEntity>`. TypeScript erases `Lite<AlbumEntity>` to `Lite`, so
     * `l instanceof …` can't discriminate the pointed-to type — this reads the lite's
     * `entityType` instead (matching subclasses). In a query the provider lowers it to
     * the same reference type-test as {@link isInstance} (entityIsInstance unwraps the
     * lite to its reference first).
     */
    static isLite<T extends Entity>(this: abstract new (...args: any[]) => T, lite: Lite<Entity> | null | undefined): lite is Lite<T> {
        if (lite == null)
            return false;
        const ctor = this;
        const t = lite.entityType;
        return t === ctor || t.prototype instanceof ctor;
    }

}

// NOTE: the query-expression result-type metadata for `.is()` / `.toLite()` / `Ctor.isInstance` /
// `Ctor.isLite` (Signum's method attributes) is RuntimeType — a LINQ-provider concern — so it lives in
// logic/index.ts (server), not here: entities/ stays RuntimeType-free.

// Close the seam TypeInfo.kind needs: reflection.ts cannot `import { Entity }` (entity.ts already
// imports reflection.ts), so it asks for the test to be installed from here instead.
registerIsPersistedEntity(ctor => ctor === Entity || ctor.prototype instanceof Entity);

export abstract class EmbeddedEntity extends BaseEntity { }

export abstract class ModelEntity extends BaseEntity { }

// Base for mixin classes (Signum's MixinEntity). A mixin contributes extra
// fields to an owning entity; it is attached with @mixin(() => [TheMixin]) on
// the entity and its fields are folded into the owner's table by the schema
// builder.
export abstract class MixinEntity extends BaseEntity { }

// One step of a member path, as a TYPE: the class that declares whatever comes NEXT. Used by
// `nicePropertyName` to reach the declaring type of a dotted path's last step — a label is keyed by
// (declaring type, member), so the intermediate steps only matter for finding that type.
//
// Deliberately NOT PropertyRoute.add: this module is imported BY propertyRoute, so reaching back would
// close a cycle. Nothing here needs a route anyway — only the chain of declaring classes.
function stepInto(ctor: Function, member: { name: string; type: MemberType }): Function | undefined {
    if (member.type === "Mixin")
        return MixinDeclarations.getMixins(ctor as Type<BaseEntity>).find(m => m.name === member.name);
    if (member.type === "Indexer")
        return ctor; // a collection index does not change the declaring type of what follows
    const fi = getTypeInfo(ctor)?.fields[member.name];
    // An element type for a collection, the entity/embedded type otherwise; undefined for a value member,
    // which is fine — a value member can only ever be the LAST step.
    return (fi?.elementType ?? fi)?.getFunction() ?? undefined;
}

/**
 * The framework's bookkeeping fields every modifiable inherits from BaseEntity / Entity — server-assigned
 * (`id`, `rowVersion`) or change tracking (`isNew`, `_snapshot`). They are not user data, so a field diff
 * skips them, and a MIXIN, whose reflected fields include them by inheritance, never owns them: copying a
 * mixin across must not carry the owner's identity or clean baseline with it.
 */
export const RESERVED_FIELDS: ReadonlySet<string> = new Set(['id', 'rowVersion', 'isNew', '_snapshot']);

/** Signum's `CopyMixinsFrom`: the fields of every mixin declared on BOTH types are copied from `source` — how
 *  a model and its entity (a workflow node and the designer's model of it) carry the same mixin across.
 *  Only the mixin's own fields: a mixin's type info also lists the bookkeeping fields it inherits
 *  ({@link RESERVED_FIELDS}), and copying `_snapshot` would hand the target the SOURCE's clean baseline. A
 *  workflow activity saved from the designer's model then lost its own (a deserialized model has none), the
 *  saver found no prior rows to orphan, and every save appended the decision options again. */
export function copyMixinsFrom(target: BaseEntity, source: BaseEntity): void {
    const sourceMixins = MixinDeclarations.getMixins(source.constructor as Type<BaseEntity>);
    for (const mixinCtor of MixinDeclarations.getMixins(target.constructor as Type<BaseEntity>)) {
        if (!sourceMixins.includes(mixinCtor))
            continue;
        const info = getTypeInfo(mixinCtor);
        if (info == null)
            continue;
        for (const fieldName of Object.keys(info.fields)) {
            if (RESERVED_FIELDS.has(fieldName))
                continue;
            (target as unknown as Record<string, unknown>)[fieldName] = (source as unknown as Record<string, unknown>)[fieldName];
        }
    }
}

// Copy each declared mixin field's default onto a freshly-created entity. altea inlines mixin
// fields onto the entity (mixin() returns `this`) but doesn't declare them there, so their
// initializers (e.g. `corrupt = false`) never run on `new Entity()` — this seeds them. Only
// declared mixin fields with a defined default are copied (never base bookkeeping props).
function applyMixinDefaults(instance: object, ctor: Type<BaseEntity>): void {
    for (const mixinCtor of MixinDeclarations.getMixins(ctor as Type<BaseEntity>)) {
        const info = getTypeInfo(mixinCtor);
        if (info == null)
            continue;
        const defaults = new (mixinCtor as new () => object)() as Record<string, unknown>;
        for (const fieldName of Object.keys(info.fields)) {
            if (RESERVED_FIELDS.has(fieldName))
                continue;
            if (defaults[fieldName] !== undefined)
                (instance as Record<string, unknown>)[fieldName] = defaults[fieldName];
        }
    }
}
