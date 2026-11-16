import type { Entity, Type } from '../../data/entity';
import { SqlPreCommand, Spacing } from '../sync/sqlPreCommand';
import type { Query } from '../query';
import type { LambdaExpression } from '../linq/expressions';
import type { RuntimeType } from '../runtimeTypes';
import type { FilterQueryArgs } from './filterQueryArgs';

// Signum's EntityEvents<T>, reached via `schema.entityEvents(ctor)`. Register by pushing onto an array.
// "Pre*" handlers run in reverse registration order, the rest in order. Every handler may be async.

// What the binder hands a queryFilter handler. `elementType` is always `new ClassType(ctor)` — redundant,
// but every handler needs it to type its lambda parameter, and the binder makes it once for all of them.
// `ctor` is what a handler shared across types (TypeAuthLogic's) uses to tell which type it is filtering.
export interface QueryFilterOptions {
    ctor: Type<Entity>;
    elementType: RuntimeType;
    args: FilterQueryArgs | undefined;
}

// Signum's FilterQueryResult<T>: a row filter's SQL predicate (`inDatabase`, spliced into every query of T)
// and — optionally — the SAME rule evaluated on materialised entities (`inMemory`, Signum's
// InMemoryFunction). A CACHED type's retrieve is served from memory only when every active filter has an
// in-memory form; a filter without one sends that retrieve to the database instead (Signum's
// `filter == null || filter.InMemoryFunction != null` test in Database.Retrieve / RetrieveList /
// RetrieveAll). Per entity, like Signum's Func<T, bool>, but it MAY return a Promise: an in-memory rule can
// read an in-memory cache, which is almost always loaded already but has to be awaited the first time.
export class QueryFilterResult<T extends Entity = Entity> {
    constructor(
        readonly inDatabase: LambdaExpression,
        readonly inMemory?: (entity: T) => boolean | Promise<boolean>,
    ) { }
}

// Signum's RegisterBinding: a value folded into the retrieval SELECT of T and set on each instance.
// `valueLambda` runs once per query, so the value is the running request's (current user, role, claims);
// undefined leaves this query without the binding (Signum's ShouldSet).
export interface AdditionalBindingSpec<T extends Entity> {
    readonly valueLambda: () => LambdaExpression | undefined;
    readonly set: (entity: T, value: unknown) => void;
}

export class EntityEvents<T extends Entity> {
    // SQL to run before a sync script deletes a row of T (see save.ts deleteSqlSync).
    readonly preDeleteSqlSync: ((entity: T) => SqlPreCommand | undefined | Promise<SqlPreCommand | undefined>)[] = [];
    // Before validation.
    readonly preSaving: ((entity: T) => void | Promise<void>)[] = [];
    // After validation, before the write.
    readonly saving: ((entity: T) => void | Promise<void>)[] = [];
    // After the write, inside the transaction.
    readonly saved: ((entity: T, args: { readonly wasNew: boolean; readonly wasModified: boolean }) => void | Promise<void>)[] = [];
    readonly retrieved: ((entity: T) => void | Promise<void>)[] = [];
    readonly preUnsafeDelete: ((query: Query<T>) => void | Promise<void>)[] = [];
    readonly preUnsafeUpdate: ((query: Query<T>) => void | Promise<void>)[] = [];
    // May return a replacement constructor lambda (e.g. altea-isolation stamps the isolation).
    readonly preUnsafeInsert: ((query: Query<T>, constructor: LambdaExpression) => LambdaExpression | void | Promise<LambdaExpression | void>)[] = [];
    // With the rows being inserted (for a @part table, the part rows: altea has no MList element to stand in for).
    readonly preBulkInsert: ((entities: readonly T[]) => void | Promise<void>)[] = [];
    // Rows of T are being written — by a save, or by a set-based DELETE / UPDATE / INSERT (a bulk insert
    // counts as an insert). For whoever only needs to know THAT T changed (a cache), not what or how;
    // runs after the matching specific event.
    readonly changed: ((method: EntityChangeMethod) => void | Promise<void>)[] = [];
    // Signum's FilterQuery: a WHERE the binder adds to every query of T. Synchronous; undefined = no filter.
    // A plain lambda is a filter with no in-memory form (see QueryFilterResult).
    readonly queryFilter: ((options: QueryFilterOptions) => LambdaExpression | QueryFilterResult<T> | undefined)[] = [];
    readonly additionalBindings: AdditionalBindingSpec<T>[] = [];
    // Entities of T materialised from a CACHE controller (a cached retrieve, or a cached reference the
    // retriever completed), once per retriever, before the `retrieved` handlers. What an additional binding
    // would have set during a SQL retrieval is set here — the cache never ran that SELECT.
    readonly retrievedFromCache: ((entities: readonly T[]) => void | Promise<void>)[] = [];

    async onPreDeleteSqlSync(entity: T): Promise<SqlPreCommand | undefined> {
        if (this.preDeleteSqlSync.length === 0)
            return undefined;
        const commands: (SqlPreCommand | undefined)[] = [];
        for (const h of [...this.preDeleteSqlSync].reverse())
            commands.push(await h(entity));
        return SqlPreCommand.combine(Spacing.Simple, ...commands);
    }

    async onPreSaving(entity: T): Promise<void> {
        for (const h of this.preSaving)
            await h(entity);
    }

    async onSaving(entity: T): Promise<void> {
        for (const h of this.saving)
            await h(entity);
    }

    async onSaved(entity: T, args: { readonly wasNew: boolean; readonly wasModified: boolean }): Promise<void> {
        for (const h of this.saved)
            await h(entity, args);
        await this.onChanged("saved");
    }

    async onChanged(method: EntityChangeMethod): Promise<void> {
        for (const h of this.changed)
            await h(method);
    }

    async onRetrievedFromCache(entities: readonly T[]): Promise<void> {
        for (const h of this.retrievedFromCache)
            await h(entities);
    }

    async onRetrieved(entity: T): Promise<void> {
        for (const h of this.retrieved)
            await h(entity);
    }

    async onPreUnsafeDelete(query: Query<T>): Promise<void> {
        for (const h of [...this.preUnsafeDelete].reverse())
            await h(query);
        await this.onChanged("executeDelete");
    }

    async onPreUnsafeUpdate(query: Query<T>): Promise<void> {
        for (const h of [...this.preUnsafeUpdate].reverse())
            await h(query);
        await this.onChanged("executeUpdate");
    }

    // The rewrites chain: each handler sees the previous one's result.
    async onPreUnsafeInsert(query: Query<T>, constructor: LambdaExpression): Promise<LambdaExpression> {
        let current = constructor;
        for (const h of [...this.preUnsafeInsert].reverse())
            current = (await h(query, current)) ?? current;
        await this.onChanged("executeInsert");
        return current;
    }

    async onPreBulkInsert(entities: readonly T[]): Promise<void> {
        for (const h of [...this.preBulkInsert].reverse())
            await h(entities);
        await this.onChanged("executeInsert");
    }
}

/** How rows of an entity type are being written (see EntityEvents.changed). */
export type EntityChangeMethod = "saved" | "executeDelete" | "executeInsert" | "executeUpdate";
