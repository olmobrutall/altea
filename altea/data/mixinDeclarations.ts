
import type { BaseEntity, Type, Entity } from './entity';
import { isLegacyMode } from './registration';

const mixinDeclarationsKey = Symbol.for('altea:mixinDeclarations');

// Mixins are stored as deferred thunks so that @mixin(() => [SomeMixin]) can
// reference a mixin class declared later in the file (forward reference). The
// thunks are resolved lazily by getMixins, called from the schema builder once
// every class is defined. Thunks live on the class constructor (legacy
// decorators have no context.metadata).
type MixinThunk = () => Type<BaseEntity>[];

// The class's own thunk array, created (seeded from inherited thunks) on first
// write. Constructors inherit statics via their prototype chain, so seeding from
// the inherited array preserves "a base class's mixins apply to subclasses" while
// the copy ensures a subclass never mutates the base class's array.
function ownThunks(ctor: any): MixinThunk[] {
    if (Object.prototype.hasOwnProperty.call(ctor, mixinDeclarationsKey))
        return ctor[mixinDeclarationsKey] as MixinThunk[];
    const inherited = ctor[mixinDeclarationsKey] as MixinThunk[] | undefined;
    const own = inherited != null ? [...inherited] : [];
    Object.defineProperty(ctor, mixinDeclarationsKey, { value: own, configurable: true, writable: true, enumerable: false });
    return own;
}

// What `register` has already declared, so a second call (both tiers share the module, tests re-run the
// overrides) is a no-op instead of a duplicate mixin.
const registered = new WeakMap<Type<BaseEntity>, Set<Type<BaseEntity>>>();

const excluded = new WeakMap<Type<BaseEntity>, Set<Type<BaseEntity>>>();

export namespace MixinDeclarations {
    /** Signum's `MixinDeclarations.Register<T, M>()`. Idempotent; must run on BOTH tiers before anything is
     *  (de)serialized or the schema is built. */
    export function register<T extends BaseEntity, M extends BaseEntity>(
        target: Type<T>,
        mixin: Type<M>,
    ): void {
        let mixins = registered.get(target);
        if (mixins == null)
            registered.set(target, mixins = new Set());
        if (mixins.has(mixin))
            return;
        mixins.add(mixin);
        ownThunks(target).push(() => [mixin]);
    }

    /** Drops a mixin a module declared on `target` (with `@mixin` or `register`), for an application whose
     *  database never had its columns — a legacy one. Idempotent; same timing as {@link register}. */
    export function exclude<T extends BaseEntity, M extends BaseEntity>(
        target: Type<T>,
        mixin: Type<M>,
    ): void {
        let mixins = excluded.get(target);
        if (mixins == null)
            excluded.set(target, mixins = new Set());
        mixins.add(mixin);
    }

    export function getMixins(target: Type<BaseEntity>): Type<BaseEntity>[] {
        const thunks = (target as any)?.[mixinDeclarationsKey] as MixinThunk[] | undefined;
        const mixins = thunks?.flatMap(t => t()) ?? [];
        const without = excluded.get(target);
        const kept = without == null ? mixins : mixins.filter(m => !without.has(m));
        const result = isLegacyMode() ? kept.filter(m => !absentInLegacy.has(m)) : kept;
        if (target != null)
            installMixinMethods(target, result);
        return result;
    }

    /** Whether `mixin` is declared on `target` — what a module's `start` asserts before relying on it. */
    export function isDeclared(target: Type<BaseEntity>, mixin: Type<BaseEntity>): boolean {
        return getMixins(target).includes(mixin);
    }
}

// A mixin's METHODS (and getters), onto its owner's prototype. `entity.mixin(M)` returns the entity itself — the
// mixin's fields live flat on it — so a method declared on the mixin class (`UserMixin.lastNameFirstName()`,
// Signum's `user.Mixin<UserMixin>().LastNameFirstName`) was missing in memory: queries expand it, but code calling
// it on a retrieved entity got "is not a function". A name the owner already has — its own members and
// everything it inherits, `toString` included — is left to the owner.
const methodsInstalled = new WeakMap<object, Set<object>>();

function installMixinMethods(target: Type<BaseEntity>, mixins: readonly Type<BaseEntity>[]): void {
    const ownerProto = (target as { prototype?: object }).prototype;
    if (ownerProto == null)
        return;
    let done = methodsInstalled.get(target);
    if (done == null)
        methodsInstalled.set(target, done = new Set());
    for (const m of mixins) {
        if (done.has(m))
            continue;
        done.add(m);
        for (let proto = (m as { prototype?: object }).prototype; proto != null && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
            for (const name of Object.getOwnPropertyNames(proto)) {
                if (name === "constructor" || name in ownerProto)
                    continue;
                const descriptor = Object.getOwnPropertyDescriptor(proto, name)!;
                if (typeof descriptor.value === "function" || descriptor.get != null)
                    Object.defineProperty(ownerProto, name, descriptor);
            }
        }
    }
}

const absentInLegacy = new Set<Type<BaseEntity>>();

// LEGACY MODE: a mixin Signum does not have (an altea addition, e.g. CodeSyncMixin) is not declared on any
// owner, so a Signum database gets none of its columns — nor the tables only it references. Code that
// reads such a mixin checks `MixinDeclarations.isDeclared` first.
export function legacyAbsentMixin(target: Type<BaseEntity>): void {
    absentInLegacy.add(target);
}

// Attaches one or more mixins to an entity: `@mixin(() => [ColaboratorsMixin])`.
// The thunk defers evaluation so mixin classes may be declared after the owner.
export function mixin(mixins: () => Type<BaseEntity>[]) {
    return function (target: Type<Entity>): void {
        ownThunks(target).push(mixins);
    };
}
