import "@altea/altea/server"; // installs Entity.save()/delete()
import { type FluentStateMachine } from "@altea/altea/server/fluentOperations";
import "@altea/altea/server/dynamicQuery/fluentIncludeQuery"; // FluentInclude.withQuery
import { AsyncLocalStorage } from "node:async_hooks";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { table } from "@altea/altea/server/table";
import { DirectedGraph } from "@altea/altea/server/directedGraph";
import type { StablePromise } from "@altea/altea/server/stablePromise";
import { UserHolder } from "@altea/altea/server/userHolder";
import { Temporal, toInt } from "@altea/altea/data/basics";
import { Lite } from "@altea/altea/data/lite";
import { UserWithClaims } from "@altea/altea/data/security";
import { EmailOwnerData } from "@altea/altea/data/emailOwnerData";
import { QueryLogic } from "@altea/altea/server/dynamicQuery/queryLogic";
import { PasswordEncoding } from "@altea/altea/server/passwordEncoding";
import { UnauthorizedAccessException } from "@altea/altea/server/exceptions";
import { ExecutionMode } from "@altea/altea/server/executionMode";
import { ResetLazy } from "@altea/altea/server/resetLazy";
import { ReflectionServer } from "@altea/altea/server/reflectionServer";
import { codify } from "@altea/altea/server/sync/stringHash";
import { CollectionMessage } from "@altea/altea/data/dynamicQueries";
import { UserEntity, UserState, UserOperation } from "../data/User";
import { RoleEntity, RoleEntity_InheritsFrom, RoleOperation, MergeStrategy } from "../data/Role";
import { UserMessage, LoginAuthMessage, AuthAdminMessage } from "../data/AuthMessages";
import type { AuthImportCtx } from "./AuthRulesXml";
import type { SqlPreCommand } from "@altea/altea/server/sync/sqlPreCommand";
// NOTE: AuthServer imports back from AuthLogic — a runtime-only cycle (both sides use the other only
// inside functions, never at module-eval), so ESM resolves it fine. AuthServer is invoked lazily from
// start() below, guarded by sb.webBuilder.
import { AuthServer } from "./AuthServer";
import type { AuthTokenConfigurationEmbedded } from "../data/AuthToken";
import { Clock } from "@altea/altea/data/utils/clock";

// Port of Signum.Authorization's AuthLogic.cs — see port/Auth.md.
//
// The AUTHENTICATION half (login, the user state machine, the system / anonymous users) plus the ROLE
// GRAPH every authorization dimension folds its rules over.
//
// Counter and hash writes go through `user.save()` directly rather than a Save operation.

/** The pluggable login seam (AD / OpenID). */
export interface ICustomAuthorizer {
    login(username: string, password: string): Promise<{ user: UserEntity; authenticationType: string }>;
}

// The specific login exceptions — the controller maps each to a field error.
export class IncorrectUsernameException extends Error { constructor(message?: string) { super(message); this.name = "IncorrectUsernameException"; } }
export class IncorrectPasswordException extends Error { constructor(message?: string) { super(message); this.name = "IncorrectPasswordException"; } }
export class UserLockedException extends Error { constructor(message?: string) { super(message); this.name = "UserLockedException"; } }

export namespace AuthLogic {
    // Modules hook post-login side effects.
    export const userLogingIn: ((user: UserEntity, loginMethod: string) => void)[] = [];

    // When set, the controller delegates login to it.
    export let authorizer: ICustomAuthorizer | null = null;

    // Lock the user after this many consecutive failures.
    export let maxFailedLoginAttempts: number | null = null;

    // Invoked JUST BEFORE the failed-attempt lockout
    // deactivates the user, so a module can react (@altea/altea-auth-reset-password mails the user a
    // reset link). Async here (altea's mail send is), and awaited by the lockout path below.
    export let onDeactivateUser: ((user: UserEntity) => Promise<void> | void) | null = null;

    // ONE slot, filled by UserTicketLogic.start: a user who can no longer log in must not stay
    // remembered on their devices, and both operations that can cause that call this. So the state
    // machine has no second code path and this module needs no knowledge of tickets. Null — the module
    // not started — means there are no tickets to revoke.
    export let onRemoveUserTickets: ((user: UserEntity) => Promise<number | null>) | null = null;

    // Signum's `UserGraph.OnDeactivated` event: an APP's handlers, run by the Deactivate operation (only —
    // Signum's MakeDormant does not raise it either) after the state is set and the tickets are revoked,
    // inside the operation's transaction.
    export const onDeactivated: ((user: UserEntity) => Promise<void> | void)[] = [];

    // The two user names {@link start} takes. WRITABLE, so a test starter can set one without a restart.
    //
    // `anonymousUserName` is the app's whole unauthenticated posture in one string. With it SET, a request
    // carrying no token is authenticated AS that user (see AuthServer.authenticate's fallback), so it
    // passes the gate on EVERY route and is limited only by that user's role rules. With it NULL, such a
    // request has no user at all and the gate rejects it unless the route is `allowAnonymous`.
    export let systemUserName: string | null = null;
    export let anonymousUserName: string | null = null;

    /**
     * The user a trusted internal flow runs as.
     *
     * The read is AUTHORIZATION-SUPPRESSED, and that is the whole point. It resolves per call through the
     * ordinary gated `retrieveUserByUsername`, so without the suppression the CALLER's own rights decide
     * whether the system user can be found: under the anonymous role (no rules → None) the read comes back
     * empty, `asSystemUser` falls through to its no-op branch, and the block runs as ANONYMOUS — silently,
     * which is the dangerous half, because its callers are precisely the ones that must NOT be subject to
     * the current caller's rights (the login failed-counter writes, an anonymous self-registration).
     */
    export async function systemUser(): Promise<UserEntity | null> {
        return systemUserName == null ? null : await withDisabled(() => retrieveUserByUsername(systemUserName!));
    }

    /**
     * The user an unauthenticated request runs as. CACHED, because with an anonymous user configured this
     * is on the path of EVERY request that carries no token — an uncached read is one extra SELECT per
     * anonymous page view. The lazy is registered on the schema builder rather than created here, so
     * `AuthLogic.resetLazies()` and the cache panel see it like every other one.
     */
    export async function anonymousUser(): Promise<UserEntity | null> {
        if (anonymousUserName == null)
            return null;
        return await anonymousUserLazy.value();
    }

    // `withDisabled` runs `fn` with authorization SUPPRESSED for its async-propagated scope — the
    // row-read filter, the save gate and isAllowedFor all short-circuit to "allowed". Used by trusted
    // internal flows (changePassword, the login failed-counter writes) that must bypass the current role's
    // rules. Backed by an AsyncLocalStorage, so it holds across awaited work inside `fn`, like UserHolder.
    const disabledStorage = new AsyncLocalStorage<boolean>();
    export function withDisabled<R>(fn: () => R): R {
        return disabledStorage.run(true, fn);
    }
    export function isEnabled(): boolean {
        // The GLOBAL check is folded in here rather than repeated at every call: a GlobalLazy factory runs
        // in ExecutionMode.global (SchemaBuilder.globalLazy), so its cache-loading queries see auth
        // suppressed — which is also what breaks the recursion where the row filter's own rule load would
        // re-enter the queryFilter provider.
        return disabledStorage.getStore() !== true && !ExecutionMode.isInGlobal();
    }

    /**
     * Everything is OPTIONAL, so an app or a test starter that wants none of it still reads as
     * `AuthLogic.start(sb)`.
     *
     * @param options.getTokenConfiguration  the settings row's `authTokens` member — how long a token
     *   stays fresh. Omitted, AuthTokenServer's defaults apply.
     */
    export function start(sb: SchemaBuilder, systemUser?: string | null, anonymousUser?: string | null,
        options?: { getTokenConfiguration?: () => StablePromise<AuthTokenConfigurationEmbedded> }): void {
        systemUserName = systemUser ?? null;
        anonymousUserName = anonymousUser ?? null;

        // `UserState.New` is the state of a user being CREATED, never stored, so it must not become a row
        // of the enum table.

        // (The Role / ExternalId claim FILLERS live in data/User.ts: a UserWithClaims is built on the
        // CLIENT too, and a filler declared in the data layer serves both tiers.)

        sb.include(RoleEntity)
            .withSave(RoleOperation.Save)
            .withDelete(RoleOperation.Delete)
            .withQuery();

        sb.schema.entityEvents(RoleEntity).saving.push(roleSaving);

        sb.include(UserEntity)
            // The deactivation sweep filters on it.
            .withIndex(q(u => u.disabledOn))
            .withStateMachine(q(u => u.state), registerUserOperations)
            .withQuery();

        QueryLogic.expressions.register(UserEntity, q(u => u.emailOwnerData()), { niceName: () => EmailOwnerData.niceName() });

        // The role graph is a globalLazy invalidated by RoleEntity. Its factory runs in
        // ExecutionMode.global, so the RoleEntity read is UNGATED — no explicit withDisabled, and no
        // re-entry into the row-filter provider.
        roleGraphLazy = sb.globalLazy(() => loadRoleGraph(), { invalidateWith: [RoleEntity] });
        // Role INHERITANCE decides what the per-role overlay computes, so the blob stales with the graph too.
        invalidateBlobWith(roleGraphLazy);

        // Invalidated by a UserEntity save, so renaming or re-roling the anonymous user takes effect
        // without a restart. (Signum's is WithoutInvalidations, i.e. never.) `useBaseImplementation`:
        // UserEntity is Transactional, and a cache-backed lazy would cache every type it names — Signum's
        // InvalidateWith.UseBaseImplementation, the local-event invalidation for exactly this case.
        anonymousUserLazy = sb.globalLazy(async () => {
            const user = await retrieveUserByUsername(anonymousUserName!);
            if (user == null)
                throw new Error(`AnonymousUser with name '${anonymousUserName}' not found`);
            return user;
        }, { invalidateWith: [UserEntity], useBaseImplementation: true, name: "AnonymousUser" });

        // When the host set a web
        // builder on the SchemaBuilder, wire the whole auth HTTP surface (authentication middleware +
        // /api/auth, the role-filtered reflection blob, and the /api/authAdmin rule-pack routes). A
        // terminal / test build leaves webBuilder undefined, so no HTTP is mounted.
        if (sb.webBuilder)
            AuthServer.start(sb.webBuilder, undefined, options?.getTokenConfiguration);
    }

    // A SWAPPABLE slot. Exact-match on userName: usernames are case-SENSITIVE here, where Signum
    // lowercases both sides.
    export let retrieveUserByUsername: (username: string) => Promise<UserEntity | null> =
        (username) => table(UserEntity).filter(q(u => u.userName == username)).singleOrNull();

    // Resolve, and reject a deactivated user outright.
    export async function retrieveUser(username: string): Promise<UserEntity | null> {
        const user = await retrieveUserByUsername(username);
        if (user != null && user.state === UserState.Deactivated)
            throw new UserLockedException(LoginAuthMessage.User0IsDeactivated.niceToString(user.userName));
        return user;
    }

    export function checkUserActive(user: UserEntity): void {
        if (user.state !== UserState.Active)
            throw new UnauthorizedAccessException(UserMessage.UserIsNotActive.niceToString());
    }

    // Hash, then delegate to the hash-comparing retrieve.
    export async function login(username: string, password: string): Promise<{ user: UserEntity; authenticationType: string }> {
        const passwordHash = PasswordEncoding.hashPassword(username, password);
        const alternatives = PasswordEncoding.hashPasswordAlternatives(username, password);
        const user = await retrieveUserAndCheckPassword(username, passwordHash, alternatives);
        onUserLogingIn(user, "Login");
        return { user, authenticationType: "database" };
    }

    export function onUserLogingIn(user: UserEntity, loginMethod: string): void {
        for (const fn of userLogingIn)
            fn(user, loginMethod);
    }

    // The password-checking core: the failed-counter / lockout handling and the on-success hash upgrade.
    async function retrieveUserAndCheckPassword(username: string, passwordHash: Buffer, alternatives: Buffer[]): Promise<UserEntity> {
        // Disabling authorization here is NOT optional: a login request is by definition not yet
        // authenticated, so it runs as whatever the anonymous fallback gives it. With an ANONYMOUS USER
        // configured that is a real role — one that cannot read UserEntity — so without this the lookup
        // below finds nothing and EVERY login fails with "is not valid". (It is latent while no app
        // configures one: with no user at all there is no role, and every gate short-circuits.) The scope
        // covers the failed-counter writes too.
        return await withDisabled(() => checkPasswordCore(username, passwordHash, alternatives));
    }

    async function checkPasswordCore(username: string, passwordHash: Buffer, alternatives: Buffer[]): Promise<UserEntity> {
        const user = await retrieveUser(username);
        if (user == null)
            throw new IncorrectUsernameException(LoginAuthMessage.Username0IsNotValid.niceToString(username));

        const stored = decodeHash(user.passwordHash);
        const candidates = [passwordHash, ...alternatives];
        const matches = stored != null && candidates.some(c => PasswordEncoding.sequenceEqual(c, stored));

        if (!matches) {
            // Written as the SYSTEM user rather than as the half-authenticated caller.
            user.loginFailedCounter++;
            await asSystemUser(() => user.save());

            if (maxFailedLoginAttempts != null && user.loginFailedCounter >= maxFailedLoginAttempts && user.state === UserState.Active) {
                // BEFORE the state flips, so a handler still
                // sees an Active user (altea-auth-reset-password mails a reset link from here).
                if (onDeactivateUser != null)
                    await onDeactivateUser(user);
                user.disabledOn = Clock.now;
                user.state = UserState.Deactivated;
                await asSystemUser(() => user.save());
                throw new UserLockedException(LoginAuthMessage.User0IsDeactivated.niceToString(user.userName));
            }
            throw new IncorrectPasswordException(LoginAuthMessage.IncorrectPassword.niceToString());
        }

        if (user.loginFailedCounter > 0) {
            user.loginFailedCounter = toInt(0);
            await asSystemUser(() => user.save());
        }

        // Upgrade a legacy (alternative) hash to the primary scheme on successful login (store the raw
        // primary-hash bytes if the stored bytes differ).
        if (user.passwordHash == null || !PasswordEncoding.sequenceEqual(Buffer.from(user.passwordHash), passwordHash)) {
            user.passwordHash = passwordHash;
            await asSystemUser(() => user.save());
        }

        return user;
    }

    /**
     * Run `fn` as the configured system user.
     * With none configured the scope is a NO-OP: the write stays attributed to whoever is current.
     *
     * EXPORTED because an application needs it too: an ANONYMOUS endpoint that writes (eastwind's
     * self-service user registration, Southwind's `PublicController.RegisterUser`) has no user of its own
     * to attribute the rows to, and running as the system user is what makes them auditable rather than
     * ownerless. It is deliberately NOT `withDisabled`: the system user's own role still applies, so an
     * anonymous route cannot write more than that role may.
     */
    export async function asSystemUser<R>(fn: () => Promise<R>): Promise<R> {
        // No system user CONFIGURED — the scope is a no-op. Configured but MISSING is a different thing:
        // a deployment error, and degrading silently would run a trusted block as whoever happened to be
        // current. Say so, the way the anonymous-user lazy already does for its own name.
        if (systemUserName == null)
            return await fn();

        const system = await systemUser();
        if (system == null)
            throw new Error(`SystemUser with name '${systemUserName}' not found`);

        return await UserHolder.withUser(await UserWithClaims.create(system), fn);
    }
}

// --- passwordHash helpers (see User.data.ts divergence note) ---
// encodeHash: a stable base64 STRING fingerprint of the hash — for the auth token's password-change
// detector (AuthTokenServer.ph). NOT for storage; the column stores the raw bytes (a Uint8Array).
export function encodeHash(hash: Buffer): string {
    return hash.toString("base64");
}
// decodeHash: the stored binary hash (a Uint8Array read from the DB) as a Buffer, for comparison.
export function decodeHash(stored: Uint8Array | null): Buffer | null {
    return stored == null ? null : Buffer.from(stored);
}

// The user activation state machine. Deactivate / MakeDormant revoke the user's remembered devices
// through `onRemoveUserTickets` (see the slot). There is no "recently disabled users" cache to invalidate
// beside it: that is an auth-TOKEN concern here — see AuthTokenServer.
function registerUserOperations(sm: FluentStateMachine<UserEntity, UserState>): void {
    sm.withConstruct(UserOperation.Create, {
        toStates: [UserState.New],
        construct: () => UserEntity.create({ state: UserState.New }),
    });

    sm.withExecute(UserOperation.Save, {
        fromStates: [UserState.Active, UserState.New],
        toStates: [UserState.Active],
        canBeNew: true,
        canBeModified: true,
        execute: async u => {
            u.state = UserState.Active;
            // passwordHash is @serialize(false), so a client-originated save carries none. altea UPDATEs
            // every column, so re-load the stored hash for an existing user to avoid nulling it out
            // New users get their hash set elsewhere (the seed, or the DoublePassword flow).
            if (!u.isNew && u.passwordHash == null) {
                const stored = await table(UserEntity).filter(q(x => x.id == u.id)).singleOrNull();
                if (stored != null)
                    u.passwordHash = stored.passwordHash;
            }
        },
    });

    sm.withExecute(UserOperation.Deactivate, {
        fromStates: [UserState.Active],
        toStates: [UserState.Deactivated],
        execute: async u => {
            u.disabledOn = Clock.now;
            u.state = UserState.Deactivated;
            // The state is set FIRST: removeTickets only acts on a user who is no longer Active, which is
            // what a handler firing after the assignment would see.
            await AuthLogic.onRemoveUserTickets?.(u);
            for (const handler of AuthLogic.onDeactivated)
                await handler(u);
        },
    });

    sm.withExecute(UserOperation.MakeDormant, {
        fromStates: [UserState.Active],
        toStates: [UserState.Dormant],
        execute: async u => {
            u.disabledOn = Clock.now;
            u.state = UserState.Dormant;
            await AuthLogic.onRemoveUserTickets?.(u);
        },
    });

    sm.withExecute(UserOperation.Reactivate, {
        fromStates: [UserState.Deactivated, UserState.Dormant],
        toStates: [UserState.Active],
        execute: u => {
            u.disabledOn = null;
            u.state = UserState.Active;
        },
    });

    sm.withDelete(UserOperation.Delete, {
        fromStates: [UserState.Deactivated, UserState.Dormant, UserState.Active],
        delete: u => u.delete(),
    });
}

// ---- Role graph ---------------------------------------------------------------------------------
//
// The inherit / merge DAG every authorization cache folds rules over: ONE async-loaded, reset-able
// snapshot (`invalidateRoles()` drops it), where Signum keeps three separate lazies. Roles are keyed by
// their Lite KEY STRING ("Role;<id>"), so the DirectedGraph uses value identity — a Lite instance is not
// reference-stable.

// The loaded role graph — Signum's RolesByLite/rolesGraph/mergeStrategies GlobalLazys as ONE immutable
// snapshot with SYNCHRONOUS folding accessors (relatedTo/getMergeStrategy/getDefaultAllowed). Every
// authorization cache holds one of these and folds its rules over it synchronously (no per-lookup await).
export class RoleGraph {
    constructor(
        readonly rolesByKey: Map<string, RoleEntity>,
        readonly graph: DirectedGraph<string>,
        // Per role: its merge strategy + the DEFAULT-allowed flag (Union → any base allowed; Intersection →
        // all base allowed; a root role → false for Union, true for Intersection).
        readonly mergeStrategies: Map<string, { strategy: MergeStrategy; defaultAllowed: boolean }>,
        readonly order: string[], // compilation order (parents before children)
    ) { }

    /** Direct inherited roles of `roleKey`. Keys, not entities. */
    relatedTo(roleKey: string): Set<string> {
        return this.graph.tryRelatedTo(roleKey);
    }
    getMergeStrategy(roleKey: string): MergeStrategy {
        return this.mergeStrategies.get(roleKey)?.strategy ?? MergeStrategy.Union;
    }
    /** The allowed value a role gets for a resource with no rule. */
    getDefaultAllowed(roleKey: string): boolean {
        return this.mergeStrategies.get(roleKey)?.defaultAllowed ?? false;
    }
    /** Roles in dependency order, parents first. */
    rolesInOrder(includeTrivialMerge = true): string[] {
        return includeTrivialMerge ? this.order : this.order.filter(k => !this.rolesByKey.get(k)!.isTrivialMerge);
    }
}

// AuthRules XML import / export delegation.
// Each authorization dimension registers a handler in its start(); AuthImportExport orchestrates
// (writes the <Roles> block + assembles/parses the document, reconciles role + resource renames centrally).
export interface AuthExportCtx {
    orderedRoleKeys: string[];             // roles in dependency order (parents first)
    roleName(key: string): string;
}
// An exporter returns its section's name (the XML element, e.g. "Types") + the section content object for
// the XMLBuilder. An importer reads its section off the parsed `auth` object and returns the SQL that
// makes the stored rules match it (Signum's ImportFromXml), or undefined when they already do.
export type AuthXmlExporter = (ctx: AuthExportCtx) => Promise<{ name: string; content: unknown }>;
export type AuthXmlImporter = (auth: Record<string, unknown>, ctx: AuthImportCtx) => Promise<SqlPreCommand | undefined>;
const exporterList: AuthXmlExporter[] = [];
const importerList: AuthXmlImporter[] = [];

// An async, reset-able snapshot created in AuthLogic.start (invalidateWith RoleEntity). Its factory runs
// in ExecutionMode.global.
let roleGraphLazy: ResetLazy<RoleGraph>;
let anonymousUserLazy: ResetLazy<UserEntity>;

// Signum's Schema_Saving. Its EntityCache(ForceNew) + AddFullGraph(role) is the map below with `role` put
// over its stored row; the trivial dependants are read from the stored rows, as Signum's query reads them.
// No IsGraphModified on a plain array, so the cycle check always runs.
async function roleSaving(role: RoleEntity): Promise<void> {
    if (!role.isNew) {
        const storedRoles = await ExecutionMode.global(() => table(RoleEntity).toArray()) as RoleEntity[];
        const rolesByKey = new Map<string, RoleEntity>(storedRoles.map(r => [r.toLite().key(), r]));
        rolesByKey.set(role.toLite().key(), role);
        const allRoles = [...rolesByKey.values()];

        const problems = DirectedGraph.generate<string>(rolesByKey.keys(),
            key => rolesByKey.get(key)!.inheritsFrom.map(row => row.inheritsFrom.key())).feedbackEdgeSet().edges;
        if (problems.length > 0)
            throw new Error(AuthAdminMessage._0CyclesHaveBeenFoundInTheGraphOfRolesDueToTheRelationships.niceToString(problems.length) + "\n" +
                problems.map(e => `${rolesByKey.get(e.from)!.name} -> ${rolesByKey.get(e.to)!.name}`).join("\n"));

        // Only trivial merge roles may inherit from trivial merge roles (an Intersection of a Union).
        const problems2 = allRoles.filter(r => !r.isTrivialMerge).flatMap(r => r.inheritsFrom
            .filter(inh => rolesByKey.get(inh.inheritsFrom.key())?.isTrivialMerge)
            .map(inh => ({ r, inh: inh.inheritsFrom })));
        if (problems2.length > 0)
            throw new Error([...problems2.groupToMap(a => a.r, a => a.inh)]
                .map(([r, gr]) => AuthAdminMessage.Role0InheritsFromTrivialMergeRole1.niceToString(r, gr.map(inh => inh.toString()).joinComma(CollectionMessage.And.niceToString())))
                .join("\n"));

        if (!role.isTrivialMerge && role.name !== await role.inDB(q(a => a.name)))
            await renameTrivialMergeDependants(storedRoles, role.toLite() as Lite<RoleEntity>, role.name);
    }
    else {
        if (role.inheritsFrom.length > 0 && !role.isTrivialMerge) {
            const problems: Lite<RoleEntity>[] = [];
            for (const a of role.inheritsFrom)
                if (a.inheritsFrom.entityOrNull?.isTrivialMerge ?? await a.inheritsFrom.inDB(q(r => r.isTrivialMerge)))
                    problems.push(a.inheritsFrom);

            if (problems.length > 0)
                throw new Error(AuthAdminMessage.Role0InheritsFromTrivialMergeRole1.niceToString(role, problems.map(p => p.toString()).joinComma(CollectionMessage.And.niceToString())));
        }
    }
}

// Trivial merge roles are named after their parents, so renaming a role renames the trivial roles that inherit
// from it, transitively.
async function renameTrivialMergeDependants(storedRoles: RoleEntity[], role: Lite<RoleEntity>, newName: string): Promise<void> {
    for (const item of storedRoles.filter(a => a.isTrivialMerge && a.inheritsFrom.some(i => i.inheritsFrom.is(role)))) {
        const itemName = AuthLogic.calculateTrivialMergeName(item.mergeStrategy,
            item.inheritsFrom.map(r => r.inheritsFrom.is(role) ? newName : r.inheritsFrom.toString()));

        const itemId = item.id;
        await table(RoleEntity).filter(q(a => a.id == itemId)).executeUpdate(q(() => ({ name: itemName })));

        await renameTrivialMergeDependants(storedRoles, item.toLite() as Lite<RoleEntity>, itemName);
    }
}

async function loadRoleGraph(): Promise<RoleGraph> {
    const roles = await table(RoleEntity).toArray();
    const rolesByKey = new Map<string, RoleEntity>(roles.map(r => [r.toLite().key(), r]));

    const graph = DirectedGraph.generate<string>(
        rolesByKey.keys(),
        key => rolesByKey.get(key)!.inheritsFrom.map(row => row.inheritsFrom.key()),
    );

    const feedback = graph.feedbackEdgeSet();
    if (!feedback.isEmpty)
        throw new Error("Cycles found in the role graph: " + feedback.edges.map(e => `${e.from} -> ${e.to}`).join(", "));

    const order = graph.compilationOrder();
    const mergeStrategies = new Map<string, { strategy: MergeStrategy; defaultAllowed: boolean }>();
    for (const key of order) {
        const role = rolesByKey.get(key)!;
        const baseDefaults = [...graph.tryRelatedTo(key)].map(p => mergeStrategies.get(p)!.defaultAllowed);
        const strategy = role.mergeStrategy;
        const defaultAllowed = strategy === MergeStrategy.Union ? baseDefaults.some(x => x) : baseDefaults.every(x => x);
        mergeStrategies.set(key, { strategy, defaultAllowed });
    }

    return new RoleGraph(rolesByKey, graph, mergeStrategies, order);
}

export namespace AuthLogic {
    /** The loaded role-graph snapshot. Its factory runs in ExecutionMode.global, so the RoleEntity read
     *  is ungated. */
    export async function roleGraph(): Promise<RoleGraph> {
        return roleGraphLazy.value();
    }

    /** Drop the cached role graph. A RoleEntity save auto-invalidates through the lazy, so this is for
     *  out-of-band callers — a set-based role delete. */
    export function invalidateRoles(): void {
        roleGraphLazy?.reset();
    }

    /**
     * Make a rule cache's invalidation also drop the cached metadata blobs, which are filtered PER ROLE and
     * so go stale for exactly the same reasons.
     *
     * Chained onto the lazy's own `onReset` rather than added to each dimension's `invalidate()`, because
     * `invalidate()` is only the out-of-band half: an ordinary rule SAVE resets the lazy through the
     * GlobalLazy's `invalidateWith` without going near it. `reset()` is the one path both take.
     *
     * `onReset` holds a single callback (not a list), so chain whatever is already there — see
     * SchedulerLogic for the same pattern.
     */
    export function invalidateBlobWith(lazy: { onReset?: () => void }): void {
        const previous = lazy.onReset;
        lazy.onReset = () => {
            previous?.();
            ReflectionServer.invalidateMetadataCache();
        };
    }

    // Async convenience wrappers over the loaded RoleGraph, for callers outside a cache (import /
    // export). The authorization caches instead HOLD the RoleGraph and fold synchronously via its
    // methods.
    export async function relatedTo(roleKey: string): Promise<Set<string>> {
        return (await roleGraph()).relatedTo(roleKey);
    }
    export async function getMergeStrategy(roleKey: string): Promise<MergeStrategy> {
        return (await roleGraph()).getMergeStrategy(roleKey);
    }
    export async function getDefaultAllowed(roleKey: string): Promise<boolean> {
        return (await roleGraph()).getDefaultAllowed(roleKey);
    }
    export async function rolesInOrder(includeTrivialMerge = true): Promise<string[]> {
        return (await roleGraph()).rolesInOrder(includeTrivialMerge);
    }

    /**
     * Resolve a user AND check the password,
     * returning null instead of throwing and WITHOUT touching the failed-login counter. Used by a
     * directory authorizer to try the local database first (a DB round-trip beats an LDAP bind), so a
     * failed probe must not count as a failed login attempt.
     */
    export async function tryRetrieveUser(username: string, password: string): Promise<UserEntity | null> {
        return await withDisabled(async () => {
            const user = await retrieveUserByUsername(username);
            if (user == null)
                return null;

            const stored = decodeHash(user.passwordHash);
            if (stored == null)
                return null;

            const candidates = [
                PasswordEncoding.hashPassword(username, password),
                ...PasswordEncoding.hashPasswordAlternatives(username, password),
            ];
            return candidates.some(c => PasswordEncoding.sequenceEqual(c, stored)) ? user : null;
        });
    }

    /**
     * A role equivalent to the Union (A + B) or Intersection (A ∩ B) of `roles`, creating a hidden trivial merge
     * role if necessary. Trivial roles of the same strategy are flattened ((A + B) + C = A + B + C), those of the
     * other strategy are kept as parents ((A + B) ∩ C). A trivial role is found by its strategy and parents, not
     * by its name. Creating one invalidates the role graph: avoid calling it per request.
     */
    export async function getOrCreateTrivialMergeRole(mergeStrategy: MergeStrategy, roles: Lite<RoleEntity>[]): Promise<Lite<RoleEntity>> {
        const distinct = dedupLites(roles);
        if (distinct.length === 0)
            throw new Error("getOrCreateTrivialMergeRole: no roles given");
        if (distinct.length === 1)
            return distinct[0]!;

        const graph = await roleGraph();

        // A role created earlier in this transaction is not in the graph yet.
        const parents = await Promise.all(distinct.map(async lite =>
            graph.rolesByKey.get(lite.key()) ?? await withDisabled(() => lite.retrieve()) as RoleEntity));
        const flat = dedupLites(parents.flatMap(role => role.isTrivialMerge && role.mergeStrategy === mergeStrategy
            ? role.inheritsFrom.map(row => row.inheritsFrom)
            : [role.toLite() as Lite<RoleEntity>]));

        if (flat.length === 1)
            return flat[0]!;

        const flatKeys = new Set(flat.map(l => l.key()));
        const sameStructure = (r: RoleEntity): boolean => r.isTrivialMerge && r.mergeStrategy === mergeStrategy &&
            r.inheritsFrom.length === flatKeys.size && r.inheritsFrom.every(i => flatKeys.has(i.inheritsFrom.key()));

        const existing = [...graph.rolesByKey.values()].find(sameStructure);
        if (existing != null)
            return existing.toLite() as Lite<RoleEntity>;

        return await withDisabled(() => ExecutionMode.global(async () => {
            // The graph reads COMMITTED state and resets only after the real commit, so a merge role created
            // earlier in THIS transaction is not in it yet: re-check in the current transaction before inserting.
            const inTransaction = (await table(RoleEntity).filter(q(r => r.isTrivialMerge)).toArray()).find(sameStructure);
            if (inTransaction != null)
                return inTransaction.toLite() as Lite<RoleEntity>;

            const created = RoleEntity.create({
                name: calculateTrivialMergeName(mergeStrategy, flat),
                mergeStrategy,
                description: null,
                isTrivialMerge: true,
                inheritsFrom: flat.map(l => RoleEntity_InheritsFrom.create({ inheritsFrom: l })),
            });
            await created.save();
            invalidateRoles();
            return created.toLite() as Lite<RoleEntity>;
        }));
    }

    /**
     * A deterministic, ≤200-char name: Union "HASH: A + B", Intersection "HASH: A ∩ B". A parent that is itself
     * a trivial merge is wrapped in parentheses.
     */
    export function calculateTrivialMergeName(mergeStrategy: MergeStrategy, roles: (Lite<RoleEntity> | string)[]): string {
        const separator = mergeStrategy === MergeStrategy.Union ? " + " : " ∩ ";
        const name = roles.map(a => a.toString())
            .map(n => n.includes(" + ") || n.includes(" ∩ ") ? "(" + n + ")" : n)
            .sort().join(separator);
        const full = codify(name, /* lowercase */ false) + ": " + name;
        return full.length <= 200 ? full : full.substring(0, 197) + "...";
    }

    /** The current user's role key, or undefined. */
    export function currentRoleKey(): string | undefined {
        return RoleEntity.current()?.key();
    }

    /** The current user's role lite, or null. Both read the claims bag through `RoleEntity.current()`,
     *  the isomorphic accessor — one claim read, one place. */
    export function currentRoleLite(): Lite<RoleEntity> | null {
        return RoleEntity.current();
    }

    /**
     * The current role AND every role it (transitively) inherits
     * from, as lites. The set an owner-scoped TypeCondition compares a "shared" asset's owner against
     * (`d.owner == null || currentRoles().includes(d.owner)`).
     *
     * SYNCHRONOUS on purpose: it is called from inside a TypeCondition's `@quoted` lambda, which the LINQ
     * binder folds to a constant while BUILDING the query (no await possible) and which also runs in memory
     * per entity. It therefore reads the ALREADY-LOADED role graph. Before the
     * graph is warm only the current role itself is returned — fail-CLOSED (fewer assets visible), and the
     * graph is warm from the first authorization check of a request.
     */
    export function currentRoles(): Lite<RoleEntity>[] {
        const current = currentRoleLite();
        if (current == null)
            return [];

        const graph = roleGraphLazy?.valueOrUndefined;
        if (graph == null)
            return [current];

        // Transitive closure of `relatedTo` (the inherited-from edges), INCLUDING the starting role.
        const keys = new Set<string>();
        const pending = [current.key()];
        while (pending.length > 0) {
            const key = pending.pop()!;
            if (keys.has(key))
                continue;
            keys.add(key);
            for (const related of graph.relatedTo(key))
                if (!keys.has(related))
                    pending.push(related);
        }

        return [...keys].map(k => graph.rolesByKey.get(k)?.toLite() as Lite<RoleEntity> | undefined)
            .filter((l): l is Lite<RoleEntity> => l != null);
    }

    /**
     * Every role that (transitively) INHERITS `role`,
     * including `role` itself. The inverse direction of `currentRoles`: "who counts as this role" rather
     * than "what does this role count as".
     *
     * Added for @altea/altea-workflow, whose lane actors may be ROLES: the users notified for an activity are
     * the users whose role is, or inherits, one of the lane's actor roles. ASYNC (it awaits the role graph),
     * unlike `currentRoles` — a notification insert is not inside a query lambda.
     */
    export async function rolesInheritingFrom(role: Lite<RoleEntity>): Promise<Lite<RoleEntity>[]> {
        const graph = await roleGraphLazy.value();
        const inverse = graph.graph.inverse();

        const keys = new Set<string>();
        const pending = [role.key()];
        while (pending.length > 0) {
            const key = pending.pop()!;
            if (keys.has(key))
                continue;
            keys.add(key);
            for (const related of inverse.tryRelatedTo(key))
                pending.push(related);
        }

        return [...keys].map(k => graph.rolesByKey.get(k)?.toLite() as Lite<RoleEntity> | undefined)
            .filter((l): l is Lite<RoleEntity> => l != null);
    }

    /** Register a dimension's AuthRules XML export / import handler. Called from each *AuthLogic.start();
     *  AuthImportExport invokes them. */
    export function registerXmlExporter(exporter: AuthXmlExporter): void { exporterList.push(exporter); }
    export function registerXmlImporter(importer: AuthXmlImporter): void { importerList.push(importer); }
    export function xmlExportersInOrder(): AuthXmlExporter[] { return exporterList; }
    export function xmlImporters(): AuthXmlImporter[] { return importerList; }
}

// Lite de-duplication by key (a Lite instance is not reference-stable, so `[...new Set(lites)]` would
// keep duplicates). Used by getOrCreateTrivialMergeRole.
function dedupLites<T extends { key(): string }>(lites: T[]): T[] {
    const seen = new Map<string, T>();
    for (const l of lites)
        if (!seen.has(l.key()))
            seen.set(l.key(), l);
    return [...seen.values()];
}
