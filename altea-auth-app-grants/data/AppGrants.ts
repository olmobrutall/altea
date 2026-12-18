import { init, reflect, setDefaultDatabaseSchema } from "@altea/altea/data/reflection";
import { Entity, MixinEntity } from "@altea/altea/data/entity";
import { Lite } from "@altea/altea/data/lite";
import { entity, part, uniqueIndex, backReference, rowOrder, valueField, quoted } from "@altea/altea/data/decorators";
import { stringLengthValidator, countIsValidator, noRepeatValidator, validate, ComparisonType } from "@altea/altea/data/validators";
import { Temporal, type int } from "@altea/altea/data/basics";
import { Clock } from "@altea/altea/data/utils/clock";
import { CurrentUser } from "@altea/altea/data/security";
import { msg } from "@altea/altea/data/utils/localization";
import type { ExecuteSymbol, DeleteSymbol, ConstructSymbol, From } from "@altea/altea/data/operations";
import { UserEntity } from "@altea/altea-auth/data/User";

// Port of Signum.Authorization.AppGrants' AppGrants.cs — see port/AppGrants.md.

/** Confidential Apps (with a backend) authenticate with a secret at the token endpoint; public ones (CLI, MCP, single-page apps) cannot hold one. */
export enum AppClientType {
    Public,
    Confidential,
}

/** PendingApproval: created from a client metadata document (CIMD) and not yet approved by an administrator. Last, so the ids of the others stay. */
export enum AppState {
    Active,
    Suspended,
    PendingApproval,
}

/** How the App came to exist. */
export enum AppOrigin {
    /** Created by an administrator. */
    Registered,
    /**
     * Created on first use from its client metadata document: the `client_id` is an https URL serving its name and
     * redirect URLs (OAuth Client ID Metadata Documents, the registration MCP hosts use). The document stays the
     * source of the redirect URLs, which are refreshed from it.
     */
    Metadata,
}

/** Revoked is final: to grant access again a new Grant is created. */
export enum GrantState {
    Active,
    Revoked,
}

/**
 * An external application (web app, CLI, MCP client…) that may act on behalf of users: an OAuth client of this
 * application, which is the authorization server (authorization code flow with PKCE). It never gets more rights
 * than the user; what it may do is defined by the Host through mixins, read into a `GrantInfo`.
 */
@entity("Main", "Master")
export class AppEntity extends Entity {
    @uniqueIndex
    @stringLengthValidator({ min: 1, max: 100 })
    name: string;

    @stringLengthValidator({ multiLine: true })
    description: string | null;

    /** The OAuth `client_id`. For a `Metadata` App, the URL of its client metadata document. */
    @uniqueIndex
    @stringLengthValidator({ min: 1, max: 200 })
    clientId: string;

    clientType: AppClientType = AppClientType.Public;

    origin: AppOrigin = AppOrigin.Registered;

    /** Only for confidential Apps. Several, so a secret can be rotated without downtime. Stored as hashes only. */
    @validate<AppEntity>(a => a.clientType === AppClientType.Public && a.clientSecrets.length > 0
        ? AppGrantsMessage.PublicAppsHaveNoSecrets.niceToString() : null)
    clientSecrets: AppEntity_ClientSecret[];

    /**
     * Where the authorization codes may be sent, matched exactly. Public Apps may also register a loopback address
     * (`http://127.0.0.1/…` or `http://localhost/…`), matched with any port (RFC 8252).
     */
    @countIsValidator(ComparisonType.GreaterThan, 0)
    @noRepeatValidator()
    @validate<AppEntity>(a => {
        const invalid = a.redirectUrls.find(r => !isValidRedirectUrl(r.url));
        return invalid == null ? null : AppGrantsMessage._0IsNotAValidRedirectUrl.niceToString(invalid.url);
    })
    redirectUrls: AppEntity_RedirectUrl[];

    /** For first-party Apps an administrator fully trusts: the Grant is created without asking the user. */
    skipConsent: boolean = false;

    state: AppState = AppState.Active;

    @quoted toString(): string { return this.name; }
}

@part
export class AppEntity_ClientSecret extends Entity {
    @backReference app: Lite<AppEntity>;
    @rowOrder rowOrder: int;

    /** SHA-256 of the secret, base64. The secret is shown once, when generated. */
    @stringLengthValidator({ min: 1, max: 100 })
    hash: string;

    @stringLengthValidator({ max: 100 })
    description: string | null;

    creationDate: Temporal.PlainDateTime = Clock.now;

    expiresAt: Temporal.PlainDateTime | null;
}

@part
export class AppEntity_RedirectUrl extends Entity {
    @backReference app: Lite<AppEntity>;
    @valueField url: string;
}

/** Absolute, without fragment, `https`; `http` only for loopback addresses. */
export function isValidRedirectUrl(url: string): boolean {
    let uri: URL;
    try {
        uri = new URL(url);
    } catch {
        return false;
    }
    return uri.hash === "" && (uri.protocol === "https:" || uri.protocol === "http:" && isLoopback(uri));
}

export function isLoopback(uri: URL): boolean {
    return uri.hostname === "localhost" || uri.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(uri.hostname);
}

export namespace AppOperation {
    export const Save: ExecuteSymbol<AppEntity> = init();
    export const Suspend: ExecuteSymbol<AppEntity> = init();
    export const Reactivate: ExecuteSymbol<AppEntity> = init();
    export const Approve: ExecuteSymbol<AppEntity> = init();
    export const CreateGrant: ConstructSymbol<GrantEntity, From<AppEntity>> = init();
}

/**
 * One user's agreement that an App may act on their behalf. The user can also be a bot user created for the App.
 * Who may manage which Grants is decided by type conditions (`AppGrantsLogic.registerUserTypeCondition`).
 */
@entity("Main", "Master")
export class GrantEntity extends Entity {
    user: Lite<UserEntity>;

    app: Lite<AppEntity>;

    state: GrantState = GrantState.Active;

    creationDate: Temporal.PlainDateTime = Clock.now;

    lastLogin: Temporal.PlainDateTime | null;

    /** The Grant the current request acts through, or null when the user is not acting through an App. */
    static current(): Lite<GrantEntity> | null {
        return CurrentUser.claim<Lite<GrantEntity>>("Delegation");
    }

    @quoted toString(): string { return this.app.toString() + " → " + this.user.toString(); }
}

export namespace GrantOperation {
    export const Save: ExecuteSymbol<GrantEntity> = init();
    export const Revoke: ExecuteSymbol<GrantEntity> = init();
    export const Delete: DeleteSymbol<GrantEntity> = init();
}

/** The authorization codes already exchanged: a code works only once, even on another server. Old rows are removed. */
@entity("System", "Transactional")
export class UsedAuthorizationCodeEntity extends Entity {
    @uniqueIndex
    @stringLengthValidator({ min: 1, max: 100 })
    codeId: string;

    usedOn: Temporal.PlainDateTime;
}

/**
 * Records the Grant through which an App created the entity, e.g. on OperationLogEntity (whose user is the Grant's
 * user). Set on the server when a new entity is saved while acting through an App.
 */
@reflect
export class GrantMixin extends MixinEntity {
    grant: Lite<GrantEntity> | null;
}

export const AppGrantsMessage = {
    TheAccessOf0HasBeenRevoked: msg("The access of {0} has been revoked"),
    TheSessionOf0HasExpiredLogInAgain: msg("The session of {0} has expired, log in again"),
    ThisEndpointIsNotAvailableToApps: msg("This endpoint is not available to Apps"),
    TheApp0IsSuspended: msg("The App {0} is suspended"),
    _0IsNotAValidRedirectUrl: msg("{0} is not a valid redirect URL: absolute, https (http only for 127.0.0.1 or localhost), without fragment"),
    PublicAppsHaveNoSecrets: msg("Public Apps have no secrets"),
    _0RequestsAccess: msg("{0} requests access"),
    OnlyTo0: msg("Only to {0}"),
    IdentifiedBy0: msg("Identified by {0}"),
    TheApp0IsWaitingForAnAdministratorToApproveIt: msg("The App {0} is waiting for an administrator to approve it"),
    Return: msg("Return"),
    Allow: msg("Allow"),
    Deny: msg("Deny"),
    GenerateSecret: msg("Generate secret"),
    OAuthClient: msg("OAuth client"),
    Access: msg("Access"),
    CopyThisSecretNowItWillNotBeShownAgain: msg("Copy this secret now, it will not be shown again:"),
};

setDefaultDatabaseSchema("auth");
