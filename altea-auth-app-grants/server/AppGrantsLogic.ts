import "@altea/altea/server"; // installs Entity.save()/delete()
import "@altea/altea/server/dynamicQuery/fluentIncludeQuery"; // FluentInclude.withQuery
import { randomUUID } from "node:crypto";
import type { SchemaBuilder } from "@altea/altea/server/schema";
import type { FluentStateMachine } from "@altea/altea/server/fluentOperations";
import type { ResetLazy } from "@altea/altea/server/resetLazy";
import { table } from "@altea/altea/server/table";
import { Transaction } from "@altea/altea/server/connection/transaction";
import { UniqueKeyException } from "@altea/altea/server/connection/databaseExceptions";
import { Operations } from "@altea/altea/server/operationLogic";
import { UserHolder } from "@altea/altea/server/userHolder";
import { AuthenticationException } from "@altea/altea/server/exceptions";
import { UserWithClaims } from "@altea/altea/data/security";
import { MixinDeclarations } from "@altea/altea/data/mixinDeclarations";
import { Temporal } from "@altea/altea/data/basics";
import { Clock } from "@altea/altea/data/utils/clock";
import type { Entity } from "@altea/altea/data/entity";
import type { Lite } from "@altea/altea/data/lite";
import { AuthLogic } from "@altea/altea-auth/server/AuthLogic";
import { AuthTokenServer } from "@altea/altea-auth/server/AuthTokenServer";
import { TypeConditionLogic } from "@altea/altea-auth/server/TypeConditionLogic";
import { UserEntity } from "@altea/altea-auth/data/User";
import { MergeStrategy, type RoleEntity } from "@altea/altea-auth/data/Role";
import type { TypeConditionSymbol } from "@altea/altea-auth/data/Rules";
import {
    AppEntity, AppEntity_RedirectUrl, AppOperation, AppOrigin, AppState, GrantEntity, GrantMixin, GrantOperation, GrantState,
    UsedAuthorizationCodeEntity, AppGrantsMessage, AppClientType,
} from "../data/AppGrants";
import { verifySecret } from "./OAuthProtocol";
import { fetchClientMetadata, isClientIdUrl, parseClientIdUrl, type ClientMetadata, type FetchedClientMetadata } from "./ClientMetadata";

// Port of Signum.Authorization.AppGrants' AppGrantsLogic.cs — see port/AppGrants.md.

/**
 * What an active Grant allows, built once from the Grant and its App (with their mixins) and cached: checked on every
 * delegated request without a database round trip. The Host derives it to add what its mixins define.
 */
export abstract class GrantInfo {
    readonly grant: Lite<GrantEntity>;
    readonly user: Lite<UserEntity>;
    readonly app: Lite<AppEntity>;

    protected constructor(grant: GrantEntity) {
        this.grant = grant.toLite();
        this.user = grant.user;
        this.app = grant.app;
    }

    /** The role the App is restricted to, intersected with the user's, so the App never gets more rights. Null: the user's role. */
    abstract get role(): Lite<RoleEntity> | null;

    /**
     * Claims the Host adds to the delegated session, next to the narrowed Role (e.g. the customer the Grant limits the App
     * to), when the token is created or refreshed. DIVERGENCE from Signum, whose type conditions read
     * `AppGrantsLogic.CurrentGrant` synchronously: altea's lazies are async, and a compiled type condition can only read
     * the request's claims (`CurrentUser.claim`), as `EmployeeEntity.current()` does.
     */
    fillClaims(_userWithClaims: UserWithClaims): void { }
}

/**
 * How an App is created for a client that registers itself with a client metadata document (CIMD), the way MCP hosts
 * do. Both lambdas run once, when the App is first seen; later fetches only refresh its redirect URLs. With neither,
 * every new App waits for an administrator (`PendingApproval`).
 */
export interface ClientMetadataOptions {
    /**
     * Whether the new App starts `Active` instead of `PendingApproval`, e.g. `m => m.host === "claude.ai"`. The
     * host is what identifies the client; the name and the rest of the document are its own claims.
     */
    isTrusted?: (metadata: ClientMetadata) => boolean | Promise<boolean>;
    /**
     * Completes the new App before it is saved: its mixins (whatever limits the Host puts on an App and its Grants,
     * not only a role), description, `skipConsent`, even its state. It arrives filled from the document, in the state
     * `isTrusted` chose. To refuse the client, throw an `OAuthException("invalid_client", …)`: the browser gets it.
     */
    createApp?: (app: AppEntity, metadata: ClientMetadata) => void | Promise<void>;
}

export interface AppGrantsOptions {
    /** Client metadata documents (CIMD). `false` turns them off: an https `client_id` is then looked up like any other. */
    clientMetadata?: ClientMetadataOptions | false;
}

export namespace AppGrantsLogic {

    /**
     * A delegated session can be used for this long after the login, even if the token configuration allows more.
     * Then the App has to log in again, so that disabling the user or the App takes effect.
     */
    export let maxDelegatedSessionHours = 8;

    export let authorizationCodeLifetimeMinutes = 5;

    let createGrantInfo: (grant: GrantEntity, app: AppEntity) => GrantInfo;

    let appsByClientId: ResetLazy<Map<string, AppEntity>>;

    /** Active Grants of active Apps, by Grant key. */
    export let activeGrants: ResetLazy<Map<string, GrantInfo>>;

    let started = false;
    export function isStarted(): boolean { return started; }

    let clientMetadataOptions: ClientMetadataOptions | false = {};

    /** Fetches a client metadata document; replaceable in tests. */
    export let fetchMetadata: (clientId: string) => Promise<FetchedClientMetadata> = fetchClientMetadata;

    /** When each client metadata document may be fetched again, by `client_id`. */
    const metadataFreshUntil = new Map<string, number>();

    /**
     * @param grantInfo  builds the Host's GrantInfo from an active Grant and its App.
     * @param options    how client metadata documents (CIMD) create Apps; by default pending an administrator.
     */
    export function start(sb: SchemaBuilder, grantInfo: (grant: GrantEntity, app: AppEntity) => GrantInfo, options: AppGrantsOptions = {}): void {
        if (sb.alreadyDefined(start))
            return;

        createGrantInfo = grantInfo;
        clientMetadataOptions = options.clientMetadata ?? {};

        sb.include(AppEntity)
            .withStateMachine(q(a => a.state), registerAppOperations)
            .withQuery();

        sb.include(GrantEntity)
            .withUniqueIndex(q(g => [g.user, g.app]), q(g => g.state == GrantState.Active))
            .withStateMachine(q(g => g.state), registerGrantOperations)
            .withQuery();

        sb.include(UsedAuthorizationCodeEntity);

        appsByClientId = sb.globalLazy(async () =>
            new Map((await table(AppEntity).toArray()).map(a => [a.clientId.toLowerCase(), a])),
            { invalidateWith: [AppEntity], name: "AppGrants.appsByClientId" });

        activeGrants = sb.globalLazy(async () => {
            const apps = new Map((await table(AppEntity).filter(q(a => a.state == AppState.Active)).toArray()).map(a => [a.toLite().key(), a]));
            const grants = await table(GrantEntity).filter(q(g => g.state == GrantState.Active)).toArray();
            return new Map(grants
                .filter(g => apps.has(g.app.key()))
                .map(g => [g.toLite().key(), createGrantInfo(g, apps.get(g.app.key())!)]));
        }, { invalidateWith: [GrantEntity, AppEntity], name: "AppGrants.activeGrants" });

        // Signum's GrantMixin.PreSaving: a new entity saved through an App records its Grant.
        sb.schema.schemaCompleted.push(schema => {
            for (const type of schema.tables.keys())
                if (MixinDeclarations.isDeclared(type, GrantMixin))
                    schema.entityEvents(type).preSaving.push(e => {
                        const grant = GrantEntity.current();
                        if (e.isNew && grant != null)
                            (e as Entity).mixin(GrantMixin).grant = grant;
                    });
        });

        AuthTokenServer.applyDelegation = applyDelegation;
        started = true;
    }

    /** A type condition for the Grants of the current user, e.g. so users manage their own Grants and administrators all. */
    export function registerUserTypeCondition(typeCondition: TypeConditionSymbol): void {
        TypeConditionLogic.registerCompile(typeCondition, GrantEntity, q(g => g.user.is(UserHolder.currentUserLite())));
    }

    /** The Grant of the current request, or undefined when the user is not acting through an App. */
    export async function currentGrant(): Promise<GrantInfo | undefined> {
        const grant = GrantEntity.current();
        return grant == null ? undefined : (await activeGrants.value()).get(grant.key());
    }

    /** The role an App acts with: the user's role ∩ the Grant's. Merge roles are created the first time a combination is used. */
    export async function effectiveRole(userRole: Lite<RoleEntity>, grantRole: Lite<RoleEntity> | null): Promise<Lite<RoleEntity>> {
        return grantRole == null ? userRole : await AuthLogic.getOrCreateTrivialMergeRole(MergeStrategy.Intersection, [userRole, grantRole]);
    }

    /**
     * The active App with this client_id, or null. With `throwError`, says why not instead: no client_id, an unknown one,
     * or a suspended App.
     */
    export async function getActiveApp(clientId: string | undefined, throwError = false): Promise<AppEntity | null> {
        if (clientId == null || clientId === "") {
            if (throwError) throw new Error("No client_id in the request");
            return null;
        }

        const app = (await appsByClientId.value()).get(clientId.toLowerCase());
        if (app == null) {
            if (throwError) throw new Error(`Unknown client_id '${clientId}'`);
            return null;
        }

        if (app.state !== AppState.Active) {
            if (throwError) throw new Error(AppGrantsMessage.TheApp0IsSuspended.niceToString(app.toString()));
            return null;
        }

        return app;
    }

    /** Whether Apps register themselves with client metadata documents, as the server metadata advertises. */
    export function clientMetadataSupported(): boolean {
        return clientMetadataOptions !== false;
    }

    /**
     * The App an authorization request names, in any state (the caller refuses a suspended one and shows a pending
     * one), or null when there is none. A `client_id` that is an https URL is a client metadata document: on first
     * use it creates the App, and later fetches, once the previous one is stale, refresh its redirect URLs. An App an
     * administrator created with such a `client_id` (origin `Registered`) is never fetched.
     */
    export async function getAuthorizingApp(clientId: string | undefined): Promise<AppEntity | null> {
        if (clientId == null || clientId === "")
            return null;

        const existing = (await appsByClientId.value()).get(clientId.toLowerCase()) ?? null;
        if (clientMetadataOptions === false || !isClientIdUrl(clientId) || existing != null && existing.origin !== AppOrigin.Metadata)
            return existing;
        if (existing?.state === AppState.Suspended)
            return existing;
        if (existing != null && (metadataFreshUntil.get(existing.clientId) ?? 0) > Date.now())
            return existing;

        parseClientIdUrl(clientId);
        const { metadata, maxAgeMs } = await fetchMetadata(clientId);
        metadataFreshUntil.set(clientId, Date.now() + maxAgeMs);

        if (existing != null) {
            const current = existing.redirectUrls.map(r => r.url);
            if (current.length === metadata.redirectUris.length && current.every((u, i) => u === metadata.redirectUris[i]))
                return existing;
            const app = await AuthLogic.withDisabled(() => table(AppEntity).filter(q(a => a.id == existing.id)).single());
            app.redirectUrls = metadata.redirectUris.map(url => AppEntity_RedirectUrl.create({ url }));
            await saveAsSystem(app);
            return app;
        }

        const names = new Set([...(await appsByClientId.value()).values()].map(a => a.name.toLowerCase()));
        const app = await newMetadataApp(metadata, clientMetadataOptions, names);
        try {
            await saveAsSystem(app);
        } catch (e) {
            // Two first requests at once: the other one created it.
            if (!(e instanceof UniqueKeyException))
                throw e;
            return await AuthLogic.withDisabled(() => table(AppEntity).filter(q(a => a.clientId == clientId)).singleOrNull());
        }
        return app;
    }

    async function saveAsSystem(app: AppEntity): Promise<void> {
        await AuthLogic.withDisabled(() => AuthLogic.asSystemUser(() => Operations.execute(app, AppOperation.Save)));
    }

    /** The user's active Grant for the App, or undefined. */
    export async function getActiveGrant(app: Lite<AppEntity>, user: Lite<UserEntity>): Promise<GrantInfo | undefined> {
        for (const g of (await activeGrants.value()).values())
            if (g.app.is(app) && g.user.is(user))
                return g;
        return undefined;
    }

    /** Whether `secret` is one of the App's current secrets. */
    export function isValidSecret(app: AppEntity, secret: string | undefined): boolean {
        const now = Clock.now;
        return verifySecret(app.clientSecrets.map(s => ({
            hash: s.hash,
            expired: s.expiresAt != null && Temporal.PlainDateTime.compare(s.expiresAt, now) <= 0,
        })), secret);
    }

    /**
     * Revokes the Grant on behalf of its App (OAuth token revocation), as its user, so the operation log records who.
     * Ignored when it is not active or belongs to another App.
     */
    export async function revokeGrant(grantLite: Lite<GrantEntity>, clientId: string): Promise<void> {
        await AuthLogic.withDisabled(async () => {
            const grant = await table(GrantEntity).filter(q(g => g.id == grantLite.id)).singleOrNull();
            if (grant == null || grant.state !== GrantState.Active)
                return;
            const app = await grant.app.retrieve();
            if (app.clientId.toLowerCase() !== clientId.toLowerCase())
                return;

            const user = await grant.user.retrieve();
            await UserHolder.withUser(await UserWithClaims.create(user), () => Operations.execute(grant, GrantOperation.Revoke));
        });
    }

    /** A new id for an authorization code. */
    export function newCodeId(): string {
        return randomUUID();
    }

    /**
     * Records that an authorization code was exchanged. False if it already was: a code works only once (RFC 6749
     * §4.1.2), on any server thanks to the unique index.
     */
    export async function markCodeAsUsed(codeId: string): Promise<boolean> {
        try {
            await AuthLogic.withDisabled(() => Transaction.forceNew(async () => {
                const limit = Clock.now.subtract({ minutes: authorizationCodeLifetimeMinutes + 5 });
                await table(UsedAuthorizationCodeEntity)
                    .filter(q(c => Temporal.PlainDateTime.compare(c.usedOn, limit) < 0))
                    .executeDelete();
                await UsedAuthorizationCodeEntity.create({ codeId, usedOn: Clock.now }).save();
            }));
            return true;
        } catch (e) {
            if (e instanceof UniqueKeyException)
                return false;
            throw e;
        }
    }

    /**
     * Narrows a delegated token to its Grant: the Grant still active, the session not too old, and the Role claim
     * replaced by the effective role. Called on every delegated token creation and refresh.
     */
    async function applyDelegation(userWithClaims: UserWithClaims, delegation: Lite<Entity>, isRefresh: boolean): Promise<void> {
        if (delegation.entityType !== GrantEntity)
            throw new AuthenticationException(`Unexpected delegation ${delegation}`);

        const grant = (await activeGrants.value()).get(delegation.key());
        if (grant == null || !grant.user.is(userWithClaims.user))
            throw new AuthenticationException(AppGrantsMessage.TheAccessOf0HasBeenRevoked.niceToString(delegation.toString()));

        const now = Clock.now;
        const start = Temporal.PlainDateTime.from(userWithClaims.claims[AuthTokenServer.sessionStartClaim] as string);
        if (Temporal.PlainDateTime.compare(start.add({ hours: maxDelegatedSessionHours }), now) < 0)
            throw new AuthenticationException(AppGrantsMessage.TheSessionOf0HasExpiredLogInAgain.niceToString(grant.app.toString()));

        const userRole = userWithClaims.claims["Role"] as Lite<RoleEntity>;
        userWithClaims.claims["Role"] = await effectiveRole(userRole, grant.role);
        grant.fillClaims(userWithClaims);

        if (!isRefresh) {
            const id = grant.grant.id;
            const recently = now.subtract({ minutes: 1 });
            await AuthLogic.withDisabled(() => table(GrantEntity)
                .filter(q(g => g.id == id && (g.lastLogin == null || Temporal.PlainDateTime.compare(g.lastLogin!, recently) < 0)))
                .executeUpdate(q(() => ({ lastLogin: now }))));
        }
    }
}

/**
 * The App for a client first seen through its metadata document, not saved: filled from the document, `Active` if
 * `isTrusted` says so (otherwise `PendingApproval`), then completed by `createApp`.
 */
export async function newMetadataApp(metadata: ClientMetadata, options: ClientMetadataOptions, takenNames: Set<string>): Promise<AppEntity> {
    const trusted = await options.isTrusted?.(metadata) ?? false;
    const app = AppEntity.create({
        name: uniqueAppName(metadata.clientName, metadata.host, takenNames),
        description: null,
        clientId: metadata.clientId,
        clientType: AppClientType.Public,
        origin: AppOrigin.Metadata,
        clientSecrets: [],
        redirectUrls: metadata.redirectUris.map(url => AppEntity_RedirectUrl.create({ url })),
        skipConsent: false,
        state: trusted ? AppState.Active : AppState.PendingApproval,
    });
    await options.createApp?.(app, metadata);
    return app;
}

/** The document's name, or with the host when another App has it (names are unique), at most 100 characters. */
export function uniqueAppName(clientName: string, host: string, taken: Set<string>): string {
    const candidates = [clientName, `${clientName} (${host})`, host].map(n => n.slice(0, 100));
    return candidates.find(n => !taken.has(n.toLowerCase())) ?? `${host} ${randomUUID()}`.slice(0, 100);
}

function registerAppOperations(sm: FluentStateMachine<AppEntity, AppState>): void {
    sm.withExecute(AppOperation.Save, {
        fromStates: [AppState.Active, AppState.Suspended, AppState.PendingApproval],
        toStates: [AppState.Active, AppState.Suspended, AppState.PendingApproval],
        canBeNew: true,
        canBeModified: true,
        execute: () => { },
    });

    sm.withExecute(AppOperation.Approve, {
        fromStates: [AppState.PendingApproval],
        toStates: [AppState.Active],
        execute: a => { a.state = AppState.Active; },
    });

    sm.withExecute(AppOperation.Suspend, {
        fromStates: [AppState.Active, AppState.PendingApproval],
        toStates: [AppState.Suspended],
        execute: a => { a.state = AppState.Suspended; },
    });

    sm.withExecute(AppOperation.Reactivate, {
        fromStates: [AppState.Suspended],
        toStates: [AppState.Active],
        execute: a => { a.state = AppState.Active; },
    });
}

function registerGrantOperations(sm: FluentStateMachine<GrantEntity, GrantState>): void {
    sm.withConstructFrom(AppEntity, AppOperation.CreateGrant, {
        toStates: [GrantState.Active],
        canConstruct: a =>
            a.state === AppState.PendingApproval ? AppGrantsMessage.TheApp0IsWaitingForAnAdministratorToApproveIt.niceToString(a.toString()) :
                a.state !== AppState.Active ? AppGrantsMessage.TheApp0IsSuspended.niceToString(a.toString()) : null,
        construct: a => GrantEntity.create({
            app: a.toLite(),
            user: UserEntity.current()!,
            state: GrantState.Active,
        }),
    });

    sm.withExecute(GrantOperation.Save, {
        fromStates: [GrantState.Active],
        toStates: [GrantState.Active],
        canBeNew: true,
        canBeModified: true,
        execute: () => { },
    });

    sm.withExecute(GrantOperation.Revoke, {
        fromStates: [GrantState.Active],
        toStates: [GrantState.Revoked],
        execute: g => { g.state = GrantState.Revoked; },
    });

    sm.withDelete(GrantOperation.Delete, {
        fromStates: [GrantState.Revoked],
        delete: async g => { await g.delete(); },
    });
}
