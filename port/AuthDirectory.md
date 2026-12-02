# Signum.Authorization.AzureAD / .OpenID / .WindowsAD → the three altea directory modules

Port ledger — see [Rest.md](Rest.md) for what belongs here rather than in the source.

Source: `old/Framework/Extensions/Signum.Authorization.AzureAD/`,
`old/Framework/Extensions/Signum.Authorization.OpenID/`,
`old/Framework/Extensions/Signum.Authorization.WindowsAD/`

The three DIRECTORY login modules — `@altea/altea-auth-azuread`, `@altea/altea-auth-openid`,
`@altea/altea-auth-windowsad`. They share everything in the first three sections; the per-module sections
follow.

## ONE authorizer, ONE shared base

Signum copies ~120 lines of "match / create / update the local user + resolve the role" into each of
`AzureADAuthorizer`, `OpenIDAuthorizer` and `WindowsADAuthorizer`. altea factors them into
`altea-auth/server/ADAuthorizer` (`ADAuthorizer<TConfig>`), leaving each module only:

- the claim NAMES it reads, and
- ONE overridable hook, `getDirectoryGroups` — the only thing that genuinely differs.

So `ExtractRoles` becomes `directoryGroups`, feeding altea-auth's single role-mapping implementation
instead of a per-module copy, and "find or create the local user" is `ADAuthorizer.findOrCreateUser`.

The shared BaseAD half — the configuration embedded, `IAutoCreateUserContext`, `ExternalUser`,
`IDirectoryInviter`, the find/create-AD-user routes, the invite-a-user UI, `ProfilePhoto.urlProviders` —
likewise lives in altea-auth, exactly as it does in `Signum.Authorization`.

**`AuthLogic.authorizer` is a single slot**, so at most ONE directory owns the login flow. As in Signum,
the APPLICATION installs it in its Starter (`AuthLogic.authorizer = new EastwindAuthorizer()`, a subclass
of the directory's authorizer) and each module's `start` takes no configuration: every route resolves it
through `XLogic.authorizer()` — the installed authorizer when it is of that module's kind, else undefined,
which the routes and the client probe answer as "not configured". So several directory modules can be
started side by side; only the one the authorizer extends signs in.

## No server-rendered configuration blob

Signum injects the browser-visible configuration into `Index.cshtml` (`window.__openIDConfig`,
`window.__azureADConfig`). altea has no server-rendered page, so each module serves it from an ANONYMOUS
endpoint the client fetches once at boot — which makes `registerOpenIDAuthenticator` /
`registerAzureADAuthenticator` **async**, and makes them SELF-GATING: a module that is not configured
answers null and stands down.

`Options.getOpenIDConfig` stays as the override seam, so a host can still supply it another way.

That same payload carries the provider ENDPOINTS, so starting the redirect needs no extra round trip where
Signum calls `/api/auth/openIDEndpoints` at click time. The endpoints route is kept anyway, since a client
may need to re-read them after a provider change.

`Reflection.isStarted()` (Signum's "call me before autoLogin" guard) has no counterpart; the ordering
requirement is documented on `registerOpenIDAuthenticator` instead.

## OpenID

- **`ConfigurationManager<OpenIdConnectConfiguration>` + `JwtSecurityTokenHandler`** → altea-auth's
  `OpenIdConnect` helper: a discovery cache plus `jose` over a locally fetched JWKS, so OpenID's
  `avoidSSLVerify` applies to the JWKS request too. Same checks — signature against the published keys,
  issuer, audience, lifetime.
- **`ClaimsPrincipal` → the verified JWT payload** (a plain claims object). `GetClaim` / `TryGetClaim`
  become property reads; a claim that is an ARRAY (some providers repeat `email`) takes its first string,
  which is what `SingleOrDefaultEx` over ASP.NET's claim collection effectively did for the single-valued
  claims read here.
- `AuthServer.OnUserPreLogin` / `AddUserSession` → `UserHolder.setCurrent` + `AuthServer.userLogged`, which
  is what altea's AuthServer login route does.
- `PropertyValidation` override → per-field `@validate`: `authority` and `clientId` are required once
  `enabled`. `GetScopes()` / `GetDiscoveryEndpoint()` stay on the entity — pure string work over its own
  fields, needed by both the server and the config DTO.
- **`ToOpenIDConfigTS()`** becomes the `OpenIDClientConfig` interface, served by the anonymous endpoint.
- **`Lite.RegisterLiteModelConstructor`** is NOT ported: altea has no lite-model entity, so a
  `Lite<UserEntity>` carries just its id and toString. Nothing here needs the external id off a lite.
- **`ReflectionServer.RegisterLike(typeof(UserADMessage) / typeof(OpenIDMessage), …)`** is NOT ported:
  altea's message containers are plain objects bundled with the client, not blob entries.

### One Signum bug fixed rather than mirrored

**`OpenIDCallback`'s ternary was inverted**, so a successful callback showed "Error" and a failure showed
the spinner. The port renders the failure on the error branch and keeps the message, rather than only
rethrowing.

## Windows AD

`System.DirectoryServices` becomes LDAP (`ldapts`, in `altea-auth-windowsad/server/WindowsDirectory`):

| Signum | altea |
| --- | --- |
| `pc.ValidateCredentials(user, pass, ContextOptions.Negotiate)` | a simple bind |
| `UserPrincipal.GetGroups(pc)` | `getGroups`: the user's `memberOf` (DIRECT groups — .NET's `GetGroups` is not transitive) plus the primary group from `primaryGroupID` |
| `GroupPrincipal.GetMembers(true)` | `getGroupMembers`: walk `member` level by level, plus the users whose `primaryGroupID` is the group |
| (ranged `member`/`memberOf`) | `readAllValues` follows `;range=` chunks, as .NET's `RangeRetriever` does |

Never use `LDAP_MATCHING_RULE_IN_CHAIN` (`…:1.2.840.113556.1.4.1941:=`) over the base DN: the DC cannot index
it and evaluates every user/group in the domain, which on a large directory runs past any time limit.
ldapts also sends `timeLimit: 10` by default; `withClient` makes every search send 0 (the DC's own policy),
as .NET does.
| `Enabled` | `userAccountControl` bit 2 |
| `userName.TryBeforeLast('@') ?? userName.TryAfter('\\') ?? userName` | the sAMAccountName inside a UPN or a domain-qualified name |

The `objectSid` byte layout is formatted to the exact `S-1-5-…` string `externalId` stores.

Login order is Signum's and worth keeping: **the local database first** (a DB round trip beats an LDAP
bind), then the directory.

### What does NOT port: integrated authentication

Windows INTEGRATED authentication (SPNEGO / Kerberos) does not port — **Node has no SSPI**. It is an
injected seam (`WindowsADServer.negotiateProvider`, null by default → a clear error); everything else in
the module works without it. `AuthClient.Options.disableWindowsAuthentication` becomes a flag that skips
the silent attempt.

The silent path must return **null, not raise**, where Signum's `throwErrors ? throw … : false` decides per
call.

Three providers ship with the module:

| Provider | Host | Needs |
|---|---|---|
| `iisForwardedIdentityProvider()` (IisForwardedIdentity) | node behind IIS on the same Windows machine | nothing in node; IIS with Windows Authentication, URL Rewrite, ARR, ASP.NET 4.x and a small managed module |
| `kerberosNegotiateProvider({ service })` (KerberosNegotiate) | Linux | `kerberos`, an **optional peer** dependency the app adds itself; keytab, krb5.conf, SPN |
| `sspiNegotiateProvider()` (SspiNegotiate) | a Windows workstation, development | `node-expose-sspi` (optional, Windows-only) |

`kerberos` is a peer, not an optional dependency, because pnpm installs an optional dependency in EVERY app
that uses the package (and then asks whether to run its native build); as a peer only an app that declares
it gets it.

### Integrated authentication behind IIS

The Signum application runs IN IIS (`AddAuthentication(IISDefaults.AuthenticationScheme)`), and IIS does the
Negotiate handshake. Node keeps that: IIS signs the browser in and proxies to node (URL Rewrite + ARR), and a
small managed module adds the account (`DOMAIN\user`) as the `X-Windows-User` request header.
`iisForwardedIdentityProvider` reads it, without a SID (the directory supplies it when needed), and the
endpoint sends no Negotiate challenge of its own (`challengesBrowser = false`).

Verified on a Windows Server test host (2026-12-02, bpmportal). Two things the first, unverified version of
this section got wrong:

- **The header cannot come from the rewrite rule.** `<set name="HTTP_X_WINDOWS_USER" value="{LOGON_USER}" />`
  is evaluated BEFORE authentication, so `{LOGON_USER}` is still empty: the browser is signed in, node gets an
  empty header, and the Windows button answers "The Negotiate provider did not resolve a Windows identity".
  The module sets the header in `PostAuthenticateRequest` — after Windows Authentication, before ARR's handler
  forwards the request.
- **The bearer token must move on BOTH sides.** The client's `WindowsADAuthenticator.registerWindowsAuthenticator`
  (bpmportal: built with `VITE_WINDOWS_AUTH=true`) sends the token on `Altea_Authorization`, because the
  browser's Negotiate exchange owns `Authorization`. The server must read it there:
  `AuthTokenServer.prepareForWindowsAuthentication()` (bpmportal: `BPMPORTAL_WINDOWS_AUTH=true` in the
  `.env.<environment>`). With only the client switched, every request after a sign-in arrives anonymous and
  the login page comes straight back — for the Windows button and the login form alike.

The header is a claim only IIS may make:

- the module SETS it on every request — empty when the request is not authenticated — so a value a browser
  sent under the same name never reaches node;
- node believes it only from a LOOPBACK peer (the socket's address — never `X-Forwarded-For`), and refuses
  it, with a logged error, from any other;
- node listens on loopback only (`HOST=127.0.0.1` for bpmportal), so nothing but IIS reaches it.

IIS setup (server roles: Windows Authentication, WebSocket Protocol, ASP.NET 4.x (`Web-Asp-Net45`); modules:
URL Rewrite, Application Request Routing with *Enable proxy* on at server level). bpmportal keeps the two
site files in `bpmportal/scripts/iis/`:

1. Site authentication: **Windows Authentication on, Anonymous off** — as the Signum site. The SPN
   `HTTP/<host name>` stays where it is for the Signum application (machine account, or the app pool
   identity with kernel-mode authentication off).
2. The site's application pool on **.NET CLR v4.0, integrated pipeline** (not "No Managed Code"): the module is
   managed code.
3. `App_Code/WindowsUserHeaderModule.cs` in the site folder — IIS compiles it on the first request, nothing
   to build:

   ```csharp
   public class WindowsUserHeaderModule : IHttpModule
   {
       public void Init(HttpApplication application)
       {
           application.PostAuthenticateRequest += (sender, e) =>
           {
               HttpContext context = ((HttpApplication)sender).Context;
               var identity = context.User == null ? null : context.User.Identity;
               string name = identity != null && identity.IsAuthenticated ? identity.Name : "";
               context.Request.Headers.Set("X-Windows-User", name);
           };
       }
       public void Dispose() { }
   }
   ```

4. The site's web.config registers the module and proxies everything to node:

   ```xml
   <configuration>
     <system.web>
       <compilation targetFramework="4.5" />
     </system.web>
     <system.webServer>
       <modules>
         <!-- preCondition="": also for the requests ARR forwards, not only managed ones -->
         <add name="WindowsUserHeader" type="WindowsUserHeaderModule" preCondition="" />
       </modules>
       <rewrite>
         <rules>
           <rule name="node" stopProcessing="true">
             <match url="(.*)" />
             <action type="Rewrite" url="http://127.0.0.1:3001/{R:1}" />
           </rule>
         </rules>
       </rewrite>
       <security>
         <requestFiltering>
           <requestLimits maxAllowedContentLength="2147483648" />
         </requestFiltering>
       </security>
     </system.webServer>
   </configuration>
   ```

   (`maxAllowedContentLength` is the Signum site's 2 GB.) No `allowedServerVariables` entry is needed.
5. Node runs as a Windows service on the same machine with `HOST=127.0.0.1` and `PORT=3001`, and the server
   half of the token switch above.

A quick check on the server, with no browser involved:
`Invoke-RestMethod -Method Post -UseDefaultCredentials -Uri "http://localhost:<site port>/api/auth/loginWindowsAuthentication?throwError=true"`
answers `authenticationType: windows` and the user when the account reaches node.

HttpPlatformHandler (IIS starting node itself) is an alternative to the service; its own
`forwardWindowsAuthToken` passes a Windows TOKEN HANDLE, which needs native code to read, so the module above
is still the way the account reaches node.

## Azure AD (Entra ID)

`Microsoft.Graph` + `Azure.Identity` become plain REST plus the client-credentials token POST, in
`altea-auth-azuread/server/MicrosoftGraph` — the same helper @altea/altea-mailing-microsoft-graph borrows
for sending.

- **THREE Azure products, one module.** A work/school tenant, Azure AD B2C and External ID each put the
  identity in different claims, so there are three claims contexts and the configured `type` picks between
  them — Signum's `config.Type switch`. A fourth context covers a directory record fetched from Graph, for
  the invite flow.
- **B2C signals "I forgot my password" as an ERROR on the sign-in popup**, which the client has to catch
  and turn into the password-reset flow. Kept as-is: it is MSAL's contract, not a choice.
- **the two Graph SEARCH PAGES are `ManualDynamicQueryCore`s named by their ROW MODEL**
  (`ActiveDirectoryUserModel` / `…GroupModel`), not by an enum member, and their column captions are the
  fields' own `@niceName` — there is no QueryDescription to hang `ColumnDisplayName` on. They also
  **re-apply the request's filters and orders IN MEMORY**, because Graph silently LOOSENS what it cannot
  express.
- **the nightly sweep uses `AutoDeactivate`**, the state that means "the directory did this, not an
  administrator" — which `ADAuthorizer.updateUserInternal` reverses when the user comes back. (Signum's
  Azure sweep does the same; its Windows one uses `Deactivate`, which looks like an oversight — see the
  Windows AD note below.)
- profile photos are cached, and Graph serves them only at fixed square sizes, so a requested size is
  rounded UP to one Graph actually serves. A cached photo stays fresh for **7 HOURS** — Signum writes
  `new TimeSpan(7, 0, 0)`, whose shape reads like a date.
- an identity's TRANSITIVE group membership is read either with the signed-in user's own token
  (delegated) or with the application's, depending on configuration.

## All three

- `Navigator.addSettings(new EntitySettings(T, view))` → `cb.configure(T).withView(…)`; the Lines come from
  their own modules (there is no `@framework/Lines` barrel);
  `formGroupHtmlAttributes={{ style: { display: "block" } }}` is `inlineCheckbox="block"`.
- `PermissionLogic.RegisterTypes(typeof(ActiveDirectoryPermission))` — the same container, registered
  through altea's own permission registry.
- The admin (configuration) client is registered from **MainAdmin**, so an anonymous visitor never loads
  that chunk.
- `Lite.RegisterLiteModelConstructor` is not ported in any of them: altea has no lite-model entity, so
  every route that Signum addresses by an external id off a lite takes the USER's own primary key instead.
- `UpdateUserInternal` is ASYNC (`updateUserInternal(user, ctx): Promise<void>`): Signum's override may
  query and save synchronously, and an application's does (supervisor, cost center). Upgrade
  `Upgrade_20261029_AsyncUpdateUserInternal` rewrites an application's override.
- `DirectoryEntry.Properties[…]` → `DirectoryUser` carries `manager` (a DN), `department` and `memberOf`
  (the DIRECT groups) always, and any attribute an application lists in
  `WindowsDirectory.extraUserAttributes` in `attributes`. `UserPrincipal.FindByIdentity(…,
  IdentityType.DistinguishedName, …)` → `WindowsDirectory.findByDistinguishedName`.
