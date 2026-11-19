import {
    ADAuthorizer, type DirectoryGroup, type IAutoCreateUserContext, type IDirectoryInviter,
} from "@altea/altea-auth/server/ADAuthorizer";
import type { ExternalUser } from "@altea/altea-auth/data/AuthDtos";
import { AuthLogic } from "@altea/altea-auth/server/AuthLogic";
import { UserEntity, UserState } from "@altea/altea-auth/data/User";
import { LoginAuthMessage } from "@altea/altea-auth/data/AuthMessages";
import { WindowsADConfigurationEmbedded } from "../data/WindowsAD";
import { WindowsADLogic } from "./WindowsADLogic";
import { WindowsDirectory, localNameOf, type DirectoryUser } from "./WindowsDirectory";

// The ONE authorizer of the three that can authenticate a typed password itself: `login` tries the local
// database FIRST (a DB round trip beats an LDAP bind), then a directory bind, then the database again so
// the ordinary failure messages come out of AuthLogic.
//
// A wrong password is a `false` from `validateCredentials`; any OTHER failure (host unreachable, TLS) must
// NOT be reported as one. Only a connection failure falls through to the database, and the caller logs it.
//
// See port/AuthDirectory.md.

/** What a directory hit carries into "create or refresh the local user". */
export class DirectoryServiceContext implements IAutoCreateUserContext {

    constructor(
        readonly config: WindowsADConfigurationEmbedded,
        /** The sAMAccountName, which becomes the local `userName`. */
        readonly userName: string,
        /** What the directory was searched BY (a UPN or `DOMAIN\user`). */
        readonly identityValue: string,
        private user: DirectoryUser | null = null,
    ) { }

    /** Resolved once, lazily. */
    async getDirectoryUser(): Promise<DirectoryUser> {
        this.user ??= await WindowsDirectory.findByIdentity(this.config, this.identityValue);
        if (this.user == null)
            throw new Error(`No Active Directory user found for '${this.identityValue}'`);
        return this.user;
    }

    /** The already-resolved directory user, if any (the synchronous property accessors need one). */
    get resolved(): DirectoryUser | null {
        return this.user;
    }

    get emailAddress(): string | null { return this.user?.mail ?? null; }
    get firstName(): string { return this.user?.givenName ?? this.userName; }
    get lastName(): string { return this.user?.surname ?? "Unknown"; }
    get externalId(): string | null { return this.user?.sid ?? null; }
}

export class WindowsADAuthorizer extends ADAuthorizer<WindowsADConfigurationEmbedded> implements IDirectoryInviter {

    /**
     * The local database first (a DB round trip beats an LDAP bind), then the directory,
     * then the database again — so a user who exists locally with a wrong password gets AuthLogic's normal
     * `IncorrectPassword`, not a directory error.
     */
    override async login(userName: string, password: string): Promise<{ user: UserEntity; authenticationType: string }> {
        // A probe, not a login: `tryRetrieveUser` does not touch the failed-attempt counter.
        if ((await AuthLogic.tryRetrieveUser(userName, password)) != null)
            return await AuthLogic.login(userName, password);

        const user = await this.loginWithWindowsADRegistry(userName, password);
        if (user != null)
            return { user, authenticationType: "adRegistry" };

        return await AuthLogic.login(userName, password);
    }

    /** Validate the credential by binding to the directory. */
    async loginWithWindowsADRegistry(userName: string, password: string): Promise<UserEntity | null> {
        return await AuthLogic.withDisabled(async () => {
            const config = await this.getConfig();
            if (config == null || !config.loginWithActiveDirectoryRegistry)
                return null;

            if (!(await WindowsDirectory.validateCredentials(config, userName, password)))
                return null;

            const localName = localNameOf(userName);
            const ctx = new DirectoryServiceContext(config, localName, userName);
            await ctx.getDirectoryUser();

            // Match by SID first, then fall back to the local name through AuthLogic.
            const user = await this.tryFindUser(ctx.externalId, localName, config.allowMatchUsersBySimpleUserName);

            if (user != null) {
                await this.updateUser(user, ctx);

                if (user.state === UserState.Deactivated)
                    throw new Error(LoginAuthMessage.User0IsDeactivated.niceToString(user.userName));

                AuthLogic.onUserLogingIn(user, "LoginWithWindowsADRegistry");
                return user;
            }

            if (!config.autoCreateUsers)
                throw this.notAssociated(localName);

            const created = await this.onCreateUser(ctx);

            if (created.state === UserState.Deactivated)
                throw new Error(LoginAuthMessage.User0IsDeactivated.niceToString(created.userName));

            AuthLogic.onUserLogingIn(created, "LoginWithWindowsADRegistry");
            return created;
        });
    }

    /** The user's AD groups as Signum's `GetGroups()` returns them (direct + primary), by NAME and by objectGUID. */
    protected override async getDirectoryGroups(ctx: IAutoCreateUserContext): Promise<DirectoryGroup[] | null> {
        if (!(ctx instanceof DirectoryServiceContext))
            return null;

        const user = await ctx.getDirectoryUser();
        const groups = await WindowsDirectory.getGroups(ctx.config, user.dn);
        return groups.map(g => ({ id: g.guid, displayName: g.name }));
    }

    // ---- IDirectoryInviter -----------------------------------------------------------------------------

    async isDirectoryConfigured(): Promise<boolean> {
        const config = await this.getConfig();
        return config != null && config.domainName != null && config.domainName.trim() !== "";
    }

    findUser(subString: string, count: number): Promise<ExternalUser[]> {
        return WindowsADLogic.searchUser(subString, count);
    }

    createFromExternalUser(user: ExternalUser): Promise<UserEntity> {
        return WindowsADLogic.createUserFromAD(user);
    }
}
