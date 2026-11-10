import { Entity, EmbeddedEntity } from "./entity";
import type { Type } from "./entity";
import { MixinDeclarations } from "./mixinDeclarations";
import { getTypeInfo, type FieldInfo, type TypeInfo } from "./reflection";

// LEGACY MODE structure: which `@part` rows are altea's stand-ins for a Signum MLIST TABLE, and whose. Moved
// here from the schema builder, which names those tables from it, because the DATA layer needs the same
// answer on both tiers: a part that is NOT an MList row stands in for a real Signum entity, and in legacy
// mode routes and authorization treat it as one (see propertyRoute.ts's `isOwnedPart`). Pure reflection —
// nothing here needs a schema.

function isEntityCtor(t: unknown): t is Type<Entity> {
    return typeof t === "function" && (t === Entity || (t as { prototype?: unknown }).prototype instanceof Entity);
}

function isEmbeddedCtor(t: unknown): boolean {
    return typeof t === "function" && (t as { prototype?: unknown }).prototype instanceof EmbeddedEntity;
}

/**
 * Is this `@part` row altea's stand-in for a Signum MLIST TABLE, and if so whose? — the owner plus the
 * COLLECTION member that holds it.
 *
 * The distinction matters beyond naming, which is why it is a predicate of its own: an MList table is not
 * an entity in Signum at all (no Ticks, its back reference is always `ParentID`, its value column is named
 * after the element TYPE), whereas a `@part` row that stands in for a real Signum ENTITY is an ordinary
 * table (it has a Ticks, and its columns are named after its fields). altea spells both `@part`, so the
 * question has to be asked structurally: a row REACHED THROUGH AN OWNER'S ARRAY is a collection row —
 * unless it is marked `@legacyTableName({ wasVirtualMList: true })`, which says Signum modelled it as a
 * standalone Entity behind a virtual MList (RuleTypeConditionEntity, TokenEquivalenceGroup).
 *
 * Both halves are load-bearing, and each is wrong alone: `UserQueryPartEntity` is a `@part` reached by a
 * single reference, so it is an entity; `OrderLineEntity` carries a standalone NAME but is reached through
 * `OrderEntity.details`, so it is an MList row (Signum's `order_details`).
 */
export function mlistRowOwner(type: Type<Entity>): { owner: Type<Entity>; members: string[] } | undefined {
    const info = getTypeInfo(type as object);
    if (info == null || info.legacyWasVirtualMList)
        return undefined;

    const backReference = info.backReferenceField;
    if (backReference == null)
        return undefined;

    const owner = backReferenceOwner(backReference);
    if (!isEntityCtor(owner))
        return undefined;

    const ownerInfo = getTypeInfo(owner);
    if (ownerInfo == null)
        return undefined;

    const members = collectionRoute(ownerInfo, type, new Set())
        ?? mixinCollectionRoute(owner as Type<Entity>, type);
    return members == null ? undefined : { owner: owner as Type<Entity>, members };
}

/**
 * A collection declared on a MIXIN of the owner: its rows point back at the OWNER entity (a mixin has no id
 * of its own), and Signum's route steps through the mixin without adding a name — UserEntity +
 * [UserContactMixin].PhoneNumbers is `user_phone_numbers`, not `user_user_contact_mixin_phone_numbers`.
 */
function mixinCollectionRoute(owner: Type<Entity>, type: Type<Entity>): string[] | undefined {
    for (const mixin of MixinDeclarations.getMixins(owner)) {
        const mixinInfo = getTypeInfo(mixin);
        const route = mixinInfo == null ? undefined : collectionRoute(mixinInfo, type, new Set());
        if (route != null)
            return route;
    }
    return undefined;
}

/**
 * The member path from an owner type down to the collection field holding `type` — `["details"]` for a
 * plain collection, `["azureAD", "roleMappings"]` for one declared inside an EMBEDDED.
 *
 * An embedded is FLATTENED onto its owner's row, so a collection declared inside one belongs to the
 * owner just as a top-level collection does (its `@backReference` points at the owner ENTITY — an
 * embedded has no id to point at). Signum models the same shape as an MList table hanging off a nested
 * PropertyRoute, which is why the path — not just the last member — is what names the table.
 */
function collectionRoute(ownerInfo: TypeInfo, type: Type<Entity>, seen: Set<unknown>): string[] | undefined {
    for (const [name, f] of Object.entries(ownerInfo.fields)) {
        if (f.array === true) {
            if (f.getFunction() === type)
                return [name];
            continue;
        }
        const embedded = f.getFunction();
        if (embedded == null || !isEmbeddedCtor(embedded) || seen.has(embedded))
            continue;
        const embeddedInfo = getTypeInfo(embedded);
        if (embeddedInfo == null)
            continue;
        seen.add(embedded);
        const inner = collectionRoute(embeddedInfo, type, seen);
        if (inner != null)
            return [name, ...inner];
    }
    return undefined;
}

/**
 * The entity a `@backReference` points at — normally the field's own declared type.
 *
 * A back reference may instead be declared `@implementedBy(() => [])` and widened by the application
 * (`decorateField(…, implementedBy(…))`), which is what a row type in a FRAMEWORK package needs when its owner is an
 * APP entity it must not name — the accommodation `ChangeLogViewLogEntity.user` already uses. It then
 * resolves to the single implementation: a `@part` row is one TABLE keyed by ONE back reference, so two
 * owners is not a shape it can have (and zero means the app forgot to widen it). Either way
 * `validateEntityArray` is what reports the mistake, with the route.
 */
export function backReferenceOwner(fi: FieldInfo): unknown {
    if (fi.implementations == null)
        return fi.getFunction();
    if (fi.implementations.kind !== 'implementedBy')
        return undefined;
    const types = fi.implementations.types();
    return types.length === 1 ? types[0] : undefined;
}
