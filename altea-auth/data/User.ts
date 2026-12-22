import { init } from "@altea/altea/data/reflection";
import { Entity } from "@altea/altea/data/entity";
import { Lite, LiteImp, registerCustomLite } from "@altea/altea/data/lite";
import type { PrimaryKey } from "@altea/altea/data/entity";
import { entity, column, uniqueIndex, avoidAttachToUniqueIndexes, quoted, serialize, legacyPropertyRoute } from "@altea/altea/data/decorators";
import { EmailOwnerData } from "@altea/altea/data/emailOwnerData";
import { stringLengthValidator, emailValidator, validate } from "@altea/altea/data/validators";
import { Temporal, type int, toInt } from "@altea/altea/data/basics";
import type { ExecuteSymbol, DeleteSymbol, ConstructSymbol } from "@altea/altea/data/operations";
import { CurrentUser, UserWithClaims, type IUserEntity, type IEmailOwnerEntity } from "@altea/altea/data/security";
import { CultureInfoEntity } from "@altea/altea/data/cultureInfoEntity";
import { RoleEntity } from "./Role";
import { TypeConditionSymbol } from "./Rules";
import { AuthAdminMessage, UserExternalIdMessage } from "./AuthMessages";
import { Enum } from "@altea/altea/data/enum";
import type { IQuery } from "@altea/altea/data/iquery";
import type { UserTicketEntity } from "./UserTicket";

// Port of Signum.Authorization's UserEntity.cs — see port/Auth.md.
//
// The application user: a login name,
// a password hash, a role, and an activation state machine (New → Active ⇄ Deactivated/Dormant).
//
// altea divergences, documented inline:
//  - `byte[]? PasswordHash [DbType(Size=128)]` → a `Uint8Array | null` binary column (the "Blob" value
//    type → bytea / varbinary(128)); server code works in Buffers (a Buffer IS a Uint8Array). @serialize(false)
//    so it never reaches the client.
//  - `UserTypeCondition` lands with the authorization phase (TypeConditionSymbol is an authorization type).
//  - Signum's `UserLiteModel` is the `UserLite` custom lite below.
//  - `UserEntity.current()` / `currentExternalId()` answer on BOTH TIERS, where Signum's read UserHolder;
//    altea declares them here as `current()` / `currentExternalId()` and they answer on BOTH tiers, through
//    the injected `CurrentUser` provider (data/security). Same for `RoleEntity.current()`.
//  - `PropertyValidation` → per-field `@validate` (altea has no entity-level validation hook).

// New = -1, the pre-Create sentinel; the rest are the live states.
// A plain numeric entity enum (like OrderState), used directly by the UserGraph state machine.
export enum UserState {
    /** Never stored — a user being created. The `markAsNotMapped` below is
     *  altea's spelling of the same thing. */
    New = -1,
    Active,
    Deactivated,
    /** Exists but cannot log in: deactivated by a directory sync, or created without a login yet. Reactivated by logic, unlike Deactivated. */
    Dormant,
}
Enum.markAsNotMapped(UserState, UserState.New);

@entity("Main", "Transactional")
export class UserEntity extends Entity implements IUserEntity, IEmailOwnerEntity {
    @uniqueIndex @avoidAttachToUniqueIndexes
    @stringLengthValidator({ min: 2, max: 100 })
    userName: string;

    // The PBKDF2 hash as raw bytes. The isomorphic
    // type is `Uint8Array` (the data layer has no node types; a Node `Buffer`, which the server stores and
    // reads, IS a Uint8Array), mapped to a bytea / varbinary(128) column (the "Blob" value type).
    // @serialize(false): the hash NEVER crosses the wire — not sent to the client (Signum suppresses it via
    // CustomWriteJsonProperty) and not accepted from it. Set server-side only (login/changePassword/seed).
    // Because a client save carries no hash and altea UPDATEs every column, UserGraph.Save preserves the
    // stored hash for an existing user (see AuthLogic.server.ts) so an admin edit doesn't wipe it.
    @serialize(false)
    @column({ size: 128 })
    accessor passwordHash: Uint8Array | null = null;

    // A transient flag (not a column). Its presence when saving
    // means a password change was started but not completed.
    @column(false)
    @validate<UserEntity>((u) =>
        u.passwordIsChanging ? AuthAdminMessage.PasswordChangeIsNotCompleted.niceToString() : null)
    passwordIsChanging: boolean = false;

    role: Lite<RoleEntity>;

    @stringLengthValidator({ max: 200 })
    @emailValidator()
    email: string | null = null;

    // The locale an email or alert addressed to this user is rendered in; null means the application default.
    cultureInfo: CultureInfoEntity | null = null;

    disabledOn: Temporal.PlainDateTime | null = null;

    mustChangePassword: boolean = false;

    // If disabled, the state must be a disabled one.
    @validate<UserEntity>((u) =>
        u.disabledOn != null && u.state !== UserState.Deactivated && u.state !== UserState.Dormant
            ? AuthAdminMessage.TheUserStateMustBeDisabled.niceToString()
            : null)
    state: UserState = UserState.New;

    /** A count, so an `int` column and not a double. */
    loginFailedCounter: int = toInt(0);

    // When false (the default) a
    // user linked to an external identity provider (Azure AD / OpenID / a Windows domain) may NOT also
    // carry a local password, so the directory is the single source of truth. A host that wants both sets
    // it to true at startup.
    static allowPasswordForUserWithExternalId: boolean = false;

    @uniqueIndex
    @stringLengthValidator({ max: 500 })
    // Refuse the combination of an external identity and a
    // local password hash unless the host opted in.
    @validate<UserEntity>((u) =>
        u.externalId != null && u.passwordHash != null && !UserEntity.allowPasswordForUserWithExternalId
            ? UserExternalIdMessage.TheUser0IsConnectedToAnExternalProviderAndCanNotHaveALocalPasswordSet.niceToString(u.userName)
            : null)
    @stringLengthValidator({ max: 500 })
    externalId: string | null = null;

    @quoted
    toString(): string {
        return this.userName;
    }

    @legacyPropertyRoute @quoted
    emailOwnerData(): EmailOwnerData {
        return EmailOwnerData.create({
            owner: this.toLite(),
            email: this.email,
            displayName: this.userName,
            cultureInfo: this.cultureInfo,
            externalId: this.externalId,
        });
    }

    /**
     * The current login's user, and — unlike Signum's,
     * which is server-only — it answers on BOTH TIERS: the server resolves it from the request's user
     * scope, the client from the logged-in user (see `CurrentUser` in altea's data/security).
     *
     * A LITE: the server has only the lite (plus the claims) once the token is decoded, so that is the
     * shape both tiers can honour. NULL when nobody is logged in — where Signum's `!` would
     * NullReference, because a nullable type says it better than a crash does.
     */
    static current(): Lite<UserEntity> | null {
        return (CurrentUser.current()?.user as Lite<UserEntity> | undefined) ?? null;
    }

    /** The external identity claim of the current login. */
    static currentExternalId(): string | null {
        return CurrentUser.claim<string>("ExternalId");
    }
}

/** Implemented in server/UserTicketLogic.ts. */
export interface UserEntity {
    /** This user's remembered devices. */
    userTickets?(): IQuery<UserTicketEntity>;
}

/**
 * The default lite of a user (Signum's UserLiteModel): its user name, its external id — what a directory
 * module needs for the profile photo of a user it only has the lite of — and an app's `photoSuffix`. An
 * app fills the suffix by overriding the registration (`registerCustomLite(UserEntity, UserLite, …, true,
 * true)`).
 */
export class UserLite extends LiteImp<UserEntity> {
    constructor(id: PrimaryKey, toStr: string, readonly userName: string, readonly externalId: string | null, readonly photoSuffix: string | null) {
        super(id, UserEntity, toStr);
    }
    static isCompatible(json: Record<string, unknown>): boolean {
        return typeof json.userName === "string";
    }
    static fromJson(json: Record<string, unknown>): Lite<UserEntity> {
        return new UserLite(json.id as PrimaryKey, (json.toStr as string) ?? "", json.userName as string,
            (json.externalId as string | null) ?? null, (json.photoSuffix as string | null) ?? null);
    }
}

registerCustomLite(UserEntity, UserLite, q(u => new UserLite(u.id, u.toString(), u.userName, u.externalId, null)), true);

// A framework-declared
// TypeConditionSymbol. `DeactivatedUsers` scopes a role to only the deactivated user rows; its predicate
// (`u => u.state == "Deactivated"`) is registered in TypeAuthLogic.start.
export namespace UserTypeCondition {
    export const DeactivatedUsers: TypeConditionSymbol = init();
}

export namespace UserOperation {
    export const Create: ConstructSymbol<UserEntity> = init();
    export const Save: ExecuteSymbol<UserEntity> = init();
    export const Reactivate: ExecuteSymbol<UserEntity> = init();
    export const Deactivate: ExecuteSymbol<UserEntity> = init();
    export const MakeDormant: ExecuteSymbol<UserEntity> = init();
    export const Delete: DeleteSymbol<UserEntity> = init();
}

// ---- The current user, on BOTH tiers -----------------------------------------------------------------

// Stamp Role / ExternalId / Culture
// onto the claims bag whenever a UserWithClaims is built from a full user. It lives HERE, in the data
// layer, because altea builds a UserWithClaims on both tiers — the server per request (UserHolder) and the
// client on every login (AppContext) — and a filler declared once serves both. That is what makes
// `RoleEntity.current()` answer in a React component as well as in a query.
//
// Culture rides as the culture NAME rather than the entity, because that is all either tier wants from it:
// the server picks the request's culture from it (webApi's requestCulture), and `UserHolder.current()`
// holds a Lite, so anything richer would cost a retrieve on every request that asks.
UserWithClaims.fillClaims.push((uwc, user) => {
    const u = user as UserEntity;
    uwc.claims["Role"] = u.role;
    uwc.claims["ExternalId"] = u.externalId;
    uwc.claims["Culture"] = u.cultureInfo?.name;
});
