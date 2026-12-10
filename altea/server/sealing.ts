import { AsyncLocalStorage } from "node:async_hooks";
import { Entity, EmbeddedEntity, type BaseEntity } from "../data/entity";
import { forEachField } from "../data/changes";

// Signum's `new EntityCache(EntityCacheType.ForceNewSealed)`, which GlobalLazy.WithoutInvalidations opens
// around every lazy factory: each entity materialised in it is `ModifiedState.Sealed`, and a sealed
// modifiable refuses every change. The value of a global lazy is SHARED by every request — one request
// changing an entity in it changed it for all of them, and could save that change.
//
// The JavaScript twin of Sealed is `Object.freeze`: an assignment to a frozen object throws in strict mode
// (all of altea's modules), as Signum's setter does. The entities the RETRIEVER materialises while the scope
// is open are recorded, and frozen once the factory returns — so the factory itself may still finish
// building its value, and only what it hands out is sealed. Their embeddeds and collections are frozen with
// them (Signum seals every Modifiable the retriever builds, MLists included); lites are not (nor are they in
// Signum), so a lite there can still load its entity.

const sealScope = new AsyncLocalStorage<Entity[]>();

/** Run `factory` so that every entity retrieved in it is sealed once it returns. */
export async function withSealedRetrieves<T>(factory: () => Promise<T>): Promise<T> {
    const retrieved: Entity[] = [];
    const value = await sealScope.run(retrieved, factory);
    for (const e of retrieved)
        seal(e);
    return value;
}

/** Called by the Retriever for each entity it populates. */
export function recordRetrieved(e: Entity): void {
    sealScope.getStore()?.push(e);
}

/** Signum's `Modified == ModifiedState.Sealed`. */
export function isSealed(m: BaseEntity): boolean {
    return Object.isFrozen(m);
}

function seal(m: BaseEntity): void {
    if (Object.isFrozen(m))
        return;
    // Nested modifiables first: freezing the owner does not freeze what its fields hold.
    forEachField(m, (_fi, value) => {
        if (Array.isArray(value))
            Object.freeze(value);   // the collection itself; its elements are sealed on their own
        else if (value instanceof EmbeddedEntity)
            seal(value);
    });
    Object.freeze(m);
}

/** The error a change to a sealed entity raises where altea can name it (Signum's "sealed" message). */
export function sealedError(e: Entity): Error {
    return new Error(`${e.constructor.name} ${String(e.id)} is sealed and can not be modified: it belongs to a global lazy shared by every request. Retrieve the entity to change it.`);
}
