import { hostname } from 'node:os';
import type { Entity, PrimaryKey, Type, View, ViewType, BaseEntity } from '../../data/entity';
import type { ResetLazy } from '../../server/resetLazy';
import type { TypeCaches } from '../typeLogic';
import { SqlPreCommand, Spacing } from '../sync/sqlPreCommand';
import { commentedError } from '../sync/syncTableRead';
import { installDefaultGenerating } from '../sync/schemaGenerator';
import { synchronizeSchemasScript, synchronizeTablesScript } from '../sync/schemaSynchronizer';
import type { Replacements } from '../sync/synchronizer';
import { SchemaAssets } from '../sync/schemaAssets';
import { EntityEvents } from './entityEvents';
import { PartOwnership } from './partOwnership';
import type { Expression } from '../linq/expressions';
import { Connector } from '../connection/connector';
import type { Table } from './table';
import { ViewBuilder } from './viewBuilder';
import { SafeConsole, Color } from '../safeConsole';
import { Clock, TimeZoneMode } from '../../data/utils/clock';
import { Temporal } from '../../data/basics';
import { GlobalLazy } from '../globalLazy';

// The name the synchronization trace prints for one pipeline step. Signum prints
// `<DeclaringType>.<MethodName>`, which TypeScript has no counterpart for — a step is a plain function —
// so it prints the FUNCTION's name. An anonymous one falls back to its position, which is a bug report
// rather than a label: every step should be a named function or an arrow bound to a named const (see the
// constructor), and where a step is built per argument it names itself (SymbolLogic, EmailModelLogic).
function stepName(step: Function, index: number): string {
    return step.name !== '' ? step.name : `synchronizing[${index}]`;
}

function safeHostname(): string {
    try { return hostname(); } catch { return "unknown"; }
}

// A step in the generation pipeline: given the schema, contributes a piece of the
// create script, or nothing. Combined in registration order by generationScript().
// Taking the schema as a parameter avoids each handler capturing it in a closure.
export type GeneratingHandler = (schema: Schema) => SqlPreCommand | undefined;

// A step in the synchronization pipeline (mirrors Signum's Schema.Synchronizing). Given the
// user's rename Replacements, contributes a piece of the migration script, or nothing. Async
// because the steps introspect the live database (the IView catalog readers). The default
// steps (schemas → tables/columns/FKs → enum rows) are seeded in the Schema constructor; apps
// may push more.
export type SynchronizingHandler = (replacements: Replacements) => Promise<SqlPreCommand | undefined>;

// Registry of all included tables, keyed by entity constructor, with name maps
// for query/serialization lookups. Built by SchemaBuilder. (EntityEvents and
// other runtime hooks are deferred to the save/query milestone.)
/** Where an embedded instance sits, handed to an `embeddedRoutePositions` callback. */
export interface RoutePosition {
    /** Clean type name of the route ROOT — the entity whose table the embedded's columns live in. */
    readonly rootType: string;
    /** The owning row's primary key. Null only for a projection with no id in scope. */
    readonly entityId: PrimaryKey | null;
    /** Dotted member path from the root entity down to the embedded ("picture", "requestContext.form"). */
    readonly propertyRoute: string;
}

export class Schema {
    // Signum's Schema.Current — the active connector's schema. Lets callers reach the schema without
    // threading a SchemaBuilder around (the connector is the single ambient source of truth after Starter).
    static get current(): Schema {
        return Connector.current().schema;
    }

    /** Signum's Schema.Version: the application's version, set by its starter and stamped on every logged exception. */
    version: string | undefined;

    /** Signum's Schema.ForceCultureInfo: when set, the ToStr column is computed under this UI culture, so it does not depend on the culture of the request that saved the entity. */
    forceCultureInfo: string | undefined;

    private machineNameValue: string | undefined;

    /**
     * Signum's Schema.MachineName: the name this server goes by in the process and scheduler tables (which
     * runner owns a row), the system event log and the email sender panels. The host name unless the starter
     * sets one — a container's host name changes with every deploy, so an app names its slot instead.
     * Exceptions and the REST log keep the real host name, as in Signum.
     */
    get machineName(): string {
        return this.machineNameValue ??= safeHostname();
    }
    set machineName(value: string) {
        this.machineNameValue = value;
    }

    readonly tables = new Map<Type<Entity>, Table>();
    readonly nameToType = new Map<string, Type<Entity>>();
    readonly typeToName = new Map<Type<Entity>, string>();

    // Signum's per-route `EntityEvents.RegisterBinding` for an EMBEDDED (its only user is
    // FilePathEmbeddedLogic.AddBinding, which tells every FilePathEmbedded which entity + member it hangs
    // off, so the client can address the file's download through its owner and the server can gate it).
    //
    // Keyed by the EMBEDDED CONSTRUCTOR, and the binder — which is building the route anyway — supplies the
    // position: one registration covers EVERY route of that embedded, where Signum needs four RegisterBinding
    // calls per route. The callback is invoked once per materialised instance, with the owning row's id.
    //
    // It has to happen in the PROJECTION and not in an `entityEvents.retrieved` handler: an embedded can be
    // projected without its owner ever being materialised — a SearchControl column over `Category.Picture`
    // selects that embedded and nothing else — and the position must survive that.
    readonly embeddedRoutePositions = new Map<Type<BaseEntity>, (embedded: any, position: RoutePosition) => void>();

    /** The role (Postgres) / login (SQL Server) the generation and migration scripts run as, and that owns the schemas and tables a sync keeps (Signum's `Schema.ExecuteAs`). */
    executeAs?: string;

    // Generation event chain (mirrors Signum's Schema.Generating). Seeded with
    // the default schema/table/FK steps; apps may push more (e.g. seed data).
    readonly generating: GeneratingHandler[] = [];

    // Synchronization event chain (mirrors Signum's Schema.Synchronizing). Seeded with the
    // default schema / tables-columns-FKs / enum-row steps; apps may push more. The step
    // functions import the IView catalog readers, but only reference Schema as a *type*, so
    // wiring them here is cycle-free.
    readonly synchronizing: SynchronizingHandler[] = [];

    // The schema's Views + stored procedures / user-defined functions (Signum's Schema.Assets).
    // Apps register assets on it (IncludeView / IncludeUserDefinedFunction / IncludeStoreProcedure)
    // and its four schema_* methods are wired into the generating / synchronizing pipelines below,
    // in Signum's order: procedures-before-tables FIRST in generating, views + procedures LAST;
    // the same before/after split in synchronizing.
    readonly assets = new SchemaAssets();

    // Type-discriminator caches (Signum's TypeLogic typeCachesLazy, held per-schema instead of
    // in process-global statics so multiple schemas can coexist in one process — e.g. the
    // offline binder tests, or any run sharing one process). Installed by TypeLogic.start()
    // from SchemaBuilder.complete(); read via the active connector's schema
    // (Connector.current().schema) during query translation / materialisation. The lazy's ASYNC
    // factory reads the TypeEntity rows from the DB (or, on a not-yet-generated / offline schema,
    // a deterministic bootstrap); an async boundary awaits `TypeLogic.ready()` to warm it, then
    // synchronous `typeToId` reads the resolved value. See typeLogic.ts.
    typeCaches!: ResetLazy<TypeCaches>;

    // Who owns which part (see PartOwnership). Lazy, so an application that never reads it (no auth)
    // never runs its multi-owner check; read it after SchemaBuilder.complete() — it is not recomputed.
    private partOwnershipValue: PartOwnership | undefined;
    /** The schema's part ownership, derived on first read. Throws on a multi-owner Part or a cyclic chain. */
    get partOwnership(): PartOwnership {
        return this.partOwnershipValue ??= PartOwnership.compute(this);
    }

    // TEST-ONLY toggle. By default `globalLazy` loads its caches in an INDEPENDENT transaction
    // (Transaction.forceNew — Signum's model: caches reflect COMMITTED state). A test that mutates rule
    // rows inside a rolled-back `Transaction.noCommit` scope and then reads them back through the cache
    // needs the reload to NEST in that ambient transaction (Transaction.create) so it sees the uncommitted
    // writes (read-your-writes). Set this true in such a test harness; leave false in production.
    globalLazyReadUncommitted = false;

    // Per-entity-type engine hooks (Signum's Schema.EntityEvents<T>()), lazily created per ctor.
    // A module registers handlers in its start(); the engine fires them from the relevant path
    // (currently only PreDeleteSqlSync, from the sync delete — see save.ts deleteSqlSync).
    private readonly entityEventsMap = new Map<Type<Entity>, EntityEvents<Entity>>();

    entityEvents<T extends Entity>(ctor: Type<T>): EntityEvents<T> {
        let ee = this.entityEventsMap.get(ctor);
        if (ee == null)
            this.entityEventsMap.set(ctor, ee = new EntityEvents<Entity>());
        return ee as unknown as EntityEvents<T>;
    }

    constructor() {
        installDefaultGenerating(this);
        // Assets.Schema_GeneratingBeforeTables runs BEFORE the table steps (a UDF a table may
        // reference must exist first), Assets.Schema_Generating LAST — mirroring Signum's
        // Generating chain order. installDefaultGenerating seeded [schemas, tables, indices,
        // enums]; splice the before-tables handler in front and append the after handler.
        this.generating.unshift(() => this.assets.schema_GeneratingBeforeTables());
        this.generating.push(() => this.assets.schema_Generating());

        // Assets.Schema_SynchronizingBeforeTables FIRST, Assets.Schema_Synchronizing LAST —
        // mirroring Signum's Synchronizing chain order. Bound to a const each, rather than written
        // inline in the push, only so the arrow takes that name: it is what the pipeline trace prints.
        const schemaAssetsBeforeTables: SynchronizingHandler = r => this.assets.schema_SynchronizingBeforeTables(r);
        const schemaAssets: SynchronizingHandler = r => this.assets.schema_Synchronizing(r);
        this.synchronizing.push(
            schemaAssetsBeforeTables,
            // No enum step: synchronizeTablesScript syncs the enum rows itself, before the foreign keys.
            synchronizeSchemasScript, synchronizeTablesScript,
            schemaAssets,
        );
    }

    // Combines every registered generating step into the full create script.
    // Requires an active Connector (the steps read its dialect SqlBuilder).
    // Returns undefined when the schema is empty.
    generationScript(): SqlPreCommand | undefined {
        return SqlPreCommand.combine(Spacing.Triple, ...this.generating.map(h => h(this)));
    }

    // Combines every registered synchronizing step into the full migration script (Signum's
    // Schema.SynchronizationScript). Requires an active Connector (the steps introspect it).
    // Returns undefined when the database already matches the model.
    async synchronizationScript(replacements: Replacements): Promise<SqlPreCommand | undefined> {
        const parts: (SqlPreCommand | undefined)[] = [];
        // Signum's SynchronizationScript wraps each synchronizing step: a thrown error becomes a
        // COMMENTED-OUT command (so the rest of the script still generates and the error is visible)
        // instead of aborting the whole synchronization. The user re-runs sync after applying the script.
        //
        // It also NARRATES the pipeline, one line per step — `<name>...` then OK / Changes / Error — and
        // that trace is what makes a sync legible: which steps ran, which of them wants to change
        // something, and (the point) which one blew up, since an error is otherwise invisible until you
        // spot a commented block somewhere in a 5000-line script. Signum prints
        // `<DeclaringType>.<MethodName>`; TypeScript has no declaring type, so a step is named by its
        // FUNCTION (see stepName) — which is why the steps registered as anonymous arrows were given
        // names.
        for (let i = 0; i < this.synchronizing.length; i++) {
            const step = this.synchronizing[i];
            const name = stepName(step, i);
            SafeConsole.writeColor(Color.white, name);
            SafeConsole.write("...");
            try {
                const result = await step(replacements);
                // Signum's three outcomes: nothing to do, something to migrate, or a step that failed.
                SafeConsole.writeLineColor(result == null ? Color.green : Color.yellow, result == null ? "OK" : "Changes");
                parts.push(result);
            } catch (e) {
                SafeConsole.writeColor(Color.red, "Error");
                SafeConsole.writeLineColor(Color.darkRed, " (...it's probably ok, execute this script and try again)");
                parts.push(commentedError(name, e));
            }
        }
        return SqlPreCommand.combine(Spacing.Triple, ...parts);
    }

    /**
     * Signum's `AllowLocalTimeZoneModeOnUtcHost`. In `TimeZoneMode.Local` datetimes are stored in the HOST
     * time zone, and a UTC host (a container without TZ) usually means a misconfiguration, so `initialize`
     * throws. Set it for an application that really runs in UTC local time.
     */
    allowLocalTimeZoneModeOnUtcHost = false;

    private assertHostTimeZone(): void {
        if (Clock.mode !== TimeZoneMode.Local || this.allowLocalTimeZoneModeOnUtcHost)
            return;
        // Signum's `TimeZoneInfo.Local.HasSameRules(TimeZoneInfo.Utc)`: no offset in winter AND in summer, so a
        // zone that only happens to sit at +00:00 today (Europe/London in January) is not mistaken for UTC.
        const zone = Temporal.Now.timeZoneId();
        const year = Temporal.Now.plainDateISO().year;
        const offsetAt = (month: number) => Temporal.PlainDateTime.from({ year, month, day: 1 }).toZonedDateTime(zone).offsetNanoseconds;
        if (offsetAt(1) === 0 && offsetAt(7) === 0)
            throw new Error(
                `Clock.mode is TimeZoneMode.Local but the host time zone (${zone}) is UTC, so datetimes would be stored in UTC. ` +
                `Set the host time zone (e.g. TZ=Europe/Berlin), use TimeZoneMode.Utc, or set schema.allowLocalTimeZoneModeOnUtcHost = true.`);
    }

    // Signum's `Schema.Initialize()` (+ the `Initializing` event). Run AFTER the database has been
    // generated / synchronized to load whatever the engine reads back from it. Modules subscribe by
    // pushing onto `initializing` (Signum's `Schema.Initializing +=`); the core step — loading the
    // TypeEntity id caches — is registered by `TypeLogic.start` (so Schema stays decoupled from
    // TypeLogic). Hosts call `schema.initialize()` instead of `TypeLogic.load(schema)` directly.
    //
    // Like Signum, it first INVALIDATES every in-memory cache: initialize is also what a host calls after
    // running a sync script or a .sql migration, and those write the database as raw SQL, behind the
    // entity events a cache invalidates on. Without it the next read (the next sync in the same terminal
    // session) is served the pre-script rows.
    readonly initializing: ((schema: Schema) => void | Promise<void>)[] = [];
    async initialize(): Promise<void> {
        this.assertHostTimeZone();

        this.invalidateCache();

        for (const h of this.initializing)
            await h(this);
    }

    // Signum's `Schema.OnInvalidateCache` + `InvalidateCache()`: drop everything held in memory that was
    // read from the database. Seeded with the global lazies (Signum's constructor does the same);
    // altea-cache adds `CacheLogic.forceReset`. Call it after changing the database outside the ORM.
    readonly invalidatingCache: (() => void)[] = [() => GlobalLazy.resetAll(false)];
    invalidateCache(): void {
        for (const h of this.invalidatingCache)
            h();
    }

    // Signum's `Schema.SchemaCompleted` — fired at the END of `SchemaBuilder.complete()`, when every
    // module has run its `start()` and so every table is included, but BEFORE any database access. The
    // hook for work that must see the WHOLE schema: altea-cache walks each cached table's dependent
    // tables to decide what else has to be cached, then builds the row readers. Distinct from
    // `initializing`, which runs later and DOES touch the database.
    readonly schemaCompleted: ((schema: Schema) => void)[] = [];
    onSchemaCompleted(): void {
        for (const h of this.schemaCompleted)
            h(this);
    }

    table<T extends Entity>(type: Type<T>): Table {
        const table = this.tables.get(type);
        if (table == null)
            throw new Error(`Type '${type.name}' is not included in the schema`);
        return table;
    }

    tryTable(type: Type<Entity>): Table | undefined {
        return this.tables.get(type);
    }

    // Raw database views (Signum's IView), built lazily by ViewBuilder and cached — the
    // analogue of Signum's Schema.View<T>(). A view is not `include`d like an entity; it is
    // materialised on first use (by Database.view / the binder's view source, or when a
    // @quoted navigation references another view).
    readonly views = new Map<ViewType, Table>();

    // The builder `view()` materialises with. Constructed with `this` so a temp-table view's FK column can
    // resolve its target entity's already-built Table (catalog views ignore it — they map scalar columns
    // only). PUBLIC and reassignable: a schema bound to a FOREIGN database — one altea reads but neither
    // generates nor synchronizes — swaps in a subclass to remap the table/column names its view classes
    // declare (ViewBuilder.tableName / .columnName). See eastwind's NorthwindPostgresViewBuilder.
    viewBuilder: ViewBuilder = new ViewBuilder(this);

    view<T extends View>(type: ViewType<T>): Table {
        let table = this.views.get(type);
        if (table == null) {
            table = this.viewBuilder.newView(type);
            this.views.set(type, table);
        }
        return table;
    }
}
