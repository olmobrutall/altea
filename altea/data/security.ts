import type { Entity } from "./entity";
import type { Lite } from "./lite";

// Port of Signum's Signum/Security/IUserEntity.cs — the CORE (framework-level) auth contracts that the
// framework's own entities (ExceptionEntity, OperationLogEntity) and the downstream altea-auth
// UserEntity both depend on. Signum keeps these in Signum.Security (core) while the concrete UserEntity
// lives in the Signum.Authorization extension; altea mirrors that split so altea (core) never imports
// altea-auth.
//
// altea divergences, documented inline:
//  - Signum's `IUserEntity : IEntity` marker becomes `interface IUserEntity extends Entity {}`. altea
//    has no IEntity interface (entities are the `Entity` CLASS); a marker interface that extends the
//    Entity class inherits its members, so `Lite<IUserEntity>` type-checks and any concrete UserEntity
//    (which extends Entity) is structurally assignable to it.
//  - `Statics.SessionVariable<UserWithClaims>` (Signum's session-scoped holder) → an async-scoped
//    context variable in server/userHolder.ts (the server equivalent). UserWithClaims itself is a plain
//    isomorphic value type shared by both ends.

/** Signum's IUserEntity marker (Signum/Security/IUserEntity.cs). */
export interface IUserEntity extends Entity { }

export type { IEmailOwnerEntity } from "./emailOwnerData";

// Signum's UserWithClaims (IUserEntity.cs): the current user plus a bag of arbitrary claims (Role,
// Culture, ExternalId, …) filled by the FillClaims hook at login. The claims are read server-side by
// RoleEntity.Current / UserEntity.CurrentExternalId etc.
export type FillClaims = (uwc: UserWithClaims, user: IUserEntity) => void;
export type FillClaimsAsync = (uwc: UserWithClaims, user: IUserEntity) => Promise<void>;

export class UserWithClaims {
    readonly user: Lite<IUserEntity>;
    readonly claims: Record<string, unknown>;

    // Signum's `static event Action<UserWithClaims, IUserEntity>? FillClaims` — modules push claim
    // fillers (e.g. AuthLogic adds "Role"/"Culture"). Ran once when a UserWithClaims is built from a
    // full user. Kept as an array so several modules can contribute (matching a multicast delegate).
    static fillClaims: FillClaims[] = [];

    /**
     * The fillers that need the DATABASE — a Signum `FillClaims` handler may query, and an application's
     * does (BPMPortal's "Represented": the users the logged-in one stands in for). A query is async here, so
     * it cannot run in the constructor: SERVER code builds a user's claims with {@link create}, which runs
     * these after the synchronous ones. The client never does (it has no database, and Signum's client has no
     * claims at all), so a claim filled only here exists only on the server.
     */
    static fillClaimsAsync: FillClaimsAsync[] = [];

    /** The server's way to build a user's claims: the constructor's fillers, then {@link fillClaimsAsync}. */
    static async create(user: IUserEntity): Promise<UserWithClaims> {
        const uwc = new UserWithClaims(user);
        for (const fill of UserWithClaims.fillClaimsAsync)
            await fill(uwc, user);
        return uwc;
    }

    constructor(user: Lite<IUserEntity>, claims: Record<string, unknown>);
    constructor(user: IUserEntity);
    constructor(userOrLite: IUserEntity | Lite<IUserEntity>, claims?: Record<string, unknown>) {
        if (claims != null) {
            this.user = userOrLite as Lite<IUserEntity>;
            this.claims = claims;
        } else {
            const user = userOrLite as IUserEntity;
            this.user = user.toLite() as Lite<IUserEntity>;
            this.claims = {};
            for (const fill of UserWithClaims.fillClaims)
                fill(this, user);
        }
    }

    getClaim(claimName: string): unknown {
        return this.claims[claimName];
    }
}

/**
 * The AMBIENT current user, as the same `UserWithClaims` on both tiers — the isomorphic half of Signum's
 * `UserHolder.Current`, which over there is server-only (its client has `AppContext.currentUser` and no
 * claims at all).
 *
 * ONE injected provider, filled by whichever tier is running:
 *  - SERVER — `server/userHolder`'s AsyncLocalStorage scope, opened per request;
 *  - CLIENT — `client/AppContext`, which rebuilds it whenever the logged-in user changes.
 *
 * That is what lets `UserEntity.current()`, `RoleEntity.current()` and an app's own
 * `EmployeeEntity.current()` be ONE accessor declared beside the entity, instead of a server function and
 * a client function that have to be kept in step. The claims themselves are filled by
 * {@link UserWithClaims.fillClaims}, which is data-layer too — so a filler written once serves both.
 */
export namespace CurrentUser {
    let provider: () => UserWithClaims | undefined = () => undefined;
    let authoritative = false;

    /** Install this tier's source. Called once, at module load, by the server's UserHolder / the client's
     *  AppContext — never by application code.
     *
     *  The SERVER's is `authoritative`: a server process can load client modules too (a server-rendered
     *  page imports a component that imports AppContext), and the client's provider replacing it would make
     *  every server-side `RoleEntity.current()` null — authorization reading "no role" process-wide. So once
     *  the server's is installed a non-authoritative one is ignored, whichever module loads first. */
    export function setProvider(p: () => UserWithClaims | undefined, options?: { authoritative?: boolean }): void {
        if (authoritative && !options?.authoritative)
            return;
        provider = p;
        authoritative = options?.authoritative === true;
    }

    /** Signum's `UserHolder.Current`: the current user + claims, or undefined outside any login. */
    export function current(): UserWithClaims | undefined {
        return provider();
    }

    /** Signum's `UserHolder.Current?.GetClaim(name)` — null when there is no user, or no such claim. */
    export function claim<T>(claimName: string): T | null {
        return (provider()?.claims[claimName] ?? null) as T | null;
    }
}
