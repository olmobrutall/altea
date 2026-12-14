# Signum.Authorization.AppGrants → @altea/altea-auth-app-grants

Port ledger — see [README.md](README.md) for what belongs here rather than in the source.

Source: `old/Framework/Extensions/Signum.Authorization.AppGrants/` (its `README.md` explains the design).

External Apps (web apps, CLIs, MCP clients) act on behalf of a user, never with more rights than the user. An
**App** is an OAuth client registered in the application, a **Grant** is one user's consent for one App, and the
App calls the ordinary API with a **delegated altea token**: the user's role ∩ the Grant's role.

## The OAuth server is written out, not a library

Signum uses OpenIddict in "degraded mode": no stores, so codes and refresh tokens are self-contained encrypted
tokens, the clients are `AppEntity` and every validation is a handler of its own. That leaves OpenIddict doing the
protocol plumbing, which is what `server/OAuthProtocol.ts` is: authorization code flow, PKCE (S256 only), refresh
tokens, RFC 7009 revocation, RFC 8252 loopback redirects, as pure functions, with `AppGrantsServer` wiring them to
the routes. `oidc-provider` was the alternative; it brings its own sessions, interaction model and storage.

- **Codes and refresh tokens are AES-256-GCM blobs**, keyed by `AuthTokenServer.deriveKey`, so the one auth
  token key covers them and they survive restarts and work on every server. Signum additionally needs a P-256
  signing key because OpenIddict requires one; nothing here signs.
- **Single-use codes** are enforced, as in Signum, by the unique index of `UsedAuthorizationCodeEntity`.
- **Refresh tokens are not rotated out**: a new one is issued on each use and the old stays valid until it
  expires, which is what OpenIddict does without a token store. Revoking any of them revokes the Grant.
- **Discovery** is RFC 8414 metadata, served at both `/.well-known/oauth-authorization-server` and
  `/.well-known/openid-configuration` (where OpenIddict serves it). No id_token is issued.
- **https** is required unless `AppGrantsServer.start(ws, { allowHttp: true })`. Behind a proxy that ends TLS,
  Express's `trust proxy` must be set for `req.secure` to see it.

## Divergences

- **`AppGrantsDeniedAttribute` / `DeniedActions` → `AppGrantsServer.deniedRoutes`**, a set of `"verb path"`
  route patterns read from the route's `HttpMeta`; `post /api/auth/changePassword` is the built-in one.
- **The delegated-request check runs in altea-auth's authorization gate** (`AuthTokenServer.validateDelegation`),
  which is where the route is known, and for WebSocket logins. The gate is async for it.
- **`AuthTokenServer.CreateToken(user, out uwc, oldToken, delegation)` → `createToken(user, { sessionStart,
  delegation, isRefresh })`** and `createTokenWithClaims`, which also returns the claims.
- **`MList<AppClientSecretEmbedded>` / `MList<string>` → `@part` rows** `AppEntity_ClientSecret` and
  `AppEntity_RedirectUrl`.
- **`GrantMixin.PreSaving` → a `preSaving` handler** registered on every type that declares the mixin, once the
  schema is complete.
- **The consent page is split** into `AuthorizePage` (reachable signed out) and a lazily loaded `ConsentForm`,
  because `Navigator` refuses an anonymous boot graph.
- **The user's token is posted as `altea_token`** (`signum_token` in Signum).
- **`Grants()` expressions on App and User** are not registered; search the Grants by `App` or `User` instead.
- **`GrantInfo.fillClaims(userWithClaims)`**, which Signum has no need of: its type conditions read
  `AppGrantsLogic.CurrentGrant` synchronously, but altea's lazies are async and a compiled type condition can only read
  the request's claims. `applyDelegation` calls it next to narrowing the Role, so what the Host puts there (eastwind:
  the Grant's customer) travels in the delegated token and is refreshed with it.

## Setup

- `AppGrantsLogic.start(sb, (grant, app) => new MyGrantInfo(grant, app))`, and
  `AppGrantsLogic.registerUserTypeCondition(typeCondition)` if users manage their own Grants.
- `AppGrantsServer.start(ws, { allowHttp: !production })` after `AuthServer.start`.
- `MixinDeclarations.register(OperationLogEntity, GrantMixin)` to record the Grant of each operation.
- `AppGrantsClient.startPublic(routes)` in the anonymous route table, `AppGrantsClient.start(cb)` in the admin one.
