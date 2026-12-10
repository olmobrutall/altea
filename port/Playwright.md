# Signum.Playwright → `@altea/altea-playwright`

Signum's test-support assembly for driving its React UI from xUnit, ported to the `playwright` LIBRARY (never `@playwright/test` — the suites are vitest, like every
other suite in the workspace, which is also the shape Signum has). The DOM
contract is identical in both frameworks — every line renders `data-property-path` + `data-changes` (altea adds `data-property-route`, below), every
frame `data-main-entity` + `data-refresh-count`, every search `data-search-count` — so the selectors and
the waiting strategies carry over unchanged. What changed is the API.

## Nothing is named by string

Signum's proxies take `object queryName`, `string token`, `string operationKey`, and its own suites read
accordingly: `SearchPageAsync(typeof(PersonEntity))`, `AddFilterAsync("Entity.Customer.Name", "Contains",
"Maria")`, `results.EntityClickAsync<PersonEntity>(1)`. C# could not do much better — `QueryTokenString<T>`
exists over there but lives in the React project, and its proxies are non-generic.

altea takes the typed thing everywhere:

| Signum | altea |
| --- | --- |
| `SearchPageAsync(typeof(OrderEntity))` | `searchPage(OrderEntity)` → `SearchPageProxy<OrderEntity>` |
| `FramePageAsync<OrderEntity>(lite)` | `framePage(order)` / `framePage(lite)` / `framePage(OrderEntity, id)` |
| `AddFilterAsync("ShipName", "Contains", "Ernst")` | `addFilterFor(o => o.shipName, FilterOperation.Contains, "Ernst")` |
| `CellTextAsync(0, "TotalPrice")` | `cellText(0, o => o.totalPrice())` |
| `ExecuteAsync(OrderOperation.Save)` (untyped symbol) | `execute(OrderOperation.Save)` — `ExecuteSymbol<T>` of THIS frame's entity |
| `EntityClickAsync<OrderEntity>(0)` | `entityClickModal(0)` — the type comes from the query |
| `data-entity` as `"Order;3"` | `liteAt(0)` → `Lite<OrderEntity>` |
| enum value as its member name | the enum VALUE (`OrderState.Ordered`), converted through the route's enum |

A column that is not a property (the `Entity` column, an aggregate, a cast) is a `QueryTokenString`, which
is the same builder the application's own `Type.token(…)` uses — so a test and the client produce the same
string, and a renamed property breaks the build rather than the run.

**This forced a core move**: `QueryTokenString` (and the unparsed `FilterOption` / `OrderOption` /
`ColumnOption` DTOs its builder methods produce) moved from `client/` to `data/dynamicQuery/`. Naming a
column is not a UI concern — the server executes stored user queries, and a node-side test cannot import
React. `client/QueryTokenString.ts` re-exports it, so no call site changed.

## Scoping: `Task<T>.Then` → a thenable

Signum's central idiom is closure-oriented, and `Then` disposes the proxy in a `finally`:

```csharp
await b.SearchPageAsync(typeof(PersonEntity)).Then(async persons => {
    await persons.Results.EntityClickAsync<PersonEntity>(1).Then(async john => { … });
});
```

Every navigation here returns a `Scope<T>` — a `PromiseLike` carrying `.scoped(body)` — so the same shape
reads the same, with no intermediate `await`:

```ts
await b.searchPage(PersonEntity).scoped(async persons => {
    await persons.results.entityClickModal(1).scoped(async john => { … });
});
```

`await using` works too (every scoped proxy implements `Symbol.asyncDispose`), and the free
`scoped(source, body)` is still there — it is what `Scope.scoped` calls.

## The test environment: snapshot / template database

Signum's `SouthwindTestClass` restores the database before EVERY test
(`Administrator.RestoreSnapshotOrDatabase()`) and then POSTs `api/cache/invalidateAll` so the running
server drops what it cached. That machinery is `Administrator` in Signum's engine, and it is ported into
altea core the same way (`altea/server/Administrator.ts`):

- `withSnapshotOrTemplateDatabase()` wraps a full generation. SQL Server takes a `CREATE DATABASE …
  AS SNAPSHOT OF` on the way out; PostgreSQL has no snapshots, so the generation is redirected into
  `<db>_Template` and the real database is created `WITH TEMPLATE` on the way out.
- `restoreSnapshotOrDatabase()` rewinds to it: `RESTORE … FROM DATABASE_SNAPSHOT` / `DROP DATABASE` +
  `CREATE DATABASE … WITH TEMPLATE` (after `pg_terminate_backend`, since Postgres refuses either statement
  while a connection is open — including the application server's pool, which reconnects).

Two altea-side additions this needed: `Connector.databaseName()` and `Connector.withDatabase(name, fn)`
(Signum's `ChangeConnectionStringDatabase`), because a database cannot be dropped from inside itself.

The cache invalidation differs. Signum posts to `api/cache/invalidateAll`, its ANONYMOUS broadcast-peer
endpoint authenticated by a shared-secret hash. An altea application whose broadcast is PostgreSQL
LISTEN/NOTIFY has no such peer endpoint, so the application-side helper uses the one a human would:
`POST /api/cache/clear`, gated by `CachePermission.InvalidateCache` (see eastwind's `test/appStack.ts`).

## Addressing a line: `data-property-path` + `data-property-route`

Signum's `data-property-path` is the line's WHOLE path (`OverallProgress.Status`); altea's is only its last member
(TypeContext.propertyPath), and `LineContainer` walks a route one step at a time, entering each step's element.
That walk fails where a view reaches a member THROUGH an embedded it never renders as a line
(`ctx.subCtx(p => p.overallProgress.status)` — BPMPortal's ProjectStatusReport, as Signum's), and two such lines
can share their last member (`overallProgress.progress` / `lastOverallProgress.progress`). So every line also
renders `data-property-route` (TypeContext.propertyRoutePath, the whole property string), and a route of more than
one step is matched by it OR by the walk (decided 2026-11-26). A row container (`as(RowType)`) matches the tail
after the collection's `/` — a `@part` row keeps its owner's path — and, for a `@valueField` row in legacy mode,
the tail without the wrapper (`Element.Status` → `KeyFiguresStates/Status`). Found by BPMPortal's
`ProjectCreateRportAsync`.

## Not ported

- `SignumPlaywrightTestClass`'s CDP debug mode (launch Chrome with a user-data-dir, connect over the
  debugging port, keep it open on failure). The suite owns the `chromium.launch()`, so watching a run is
  `headless: false` / `slowMo` there — which is what that machinery re-created for xUnit.
- `EntityListProxy` (altea has no EntityList line), `EnumCheckBoxListProxy`, `MultiValueLineProxy`.
- `Signum.Playwright.Workflow` (the `CaseFrame` page / modal proxies).
- `ContextMenuProxy.WaitNotLoadingAsync`: the row context menu is not rendered until its items loaded,
  so there is no `.sf-tm-selected-loading` item in it to wait on.

## The modal / panel proxies — where they differ from Signum

Ported one for one (`AutoLineModalProxy`, `WidgetContainer`, `ColumnEditorProxy`, `ContextMenuProxy` +
`SearchContextMenu`, `SearchValueLineProxy`, `ToolbarSidebarProxy`, `HtmlEditorLineProxy`,
`GuidBoxLineProxy`, and the `ModalProxy` members `okWaitClosed` / `okWaitFrameModal` / …). Entry points:
`asAutoLineModal(modal, route)` / `asValueLineModal(modal, Type, a => a.member)`, `framePage.widgets`,
`searchControl.columnEditor`, `results.contextMenu(row, token?)`, `lines.getSearchValueLine(Query)`,
`lines.searchControl(Query)`, `lines.guid(…)` / `lines.htmlEditor(…)`, `new ToolbarSidebarProxy(page)`.
`ValidationSummaryContainer` is `validationSummary` / `validationErrors()` on `EntityButtonContainer`.

Selectors that are NOT Signum's, because Signum's proxy names something neither React renders:

| Signum's proxy | The DOM (both frameworks) | Used here |
| --- | --- | --- |
| `ul.sf-widgets` | `div.sf-widgets` | `.sf-widgets` |
| quick link `a[data-name='…']` | `a.sf-quick-link[data-key]` | `a[data-key='…']` — a quick link is named by its KEY |
| column editor `.button.close` | `button.btn-close` | `button.btn-close` |
| `.html-editor, [contenteditable='true'], iframe` | `.sf-html-editor .public-DraftEditor-content` | the latter; it also matches a READ-ONLY editor, which `[contenteditable='true']` cannot. No iframe branch (no TinyMCE) |
| `consumeAlert`: `.modal-dialog .message-modal` + role button "OK" | `.modal-dialog.message-modal` is ONE element, in its own modal | `getMessageModal(page)` + `button[name='ok']` |

Behaviour that differs:

- `ContextMenuProxy.execute` CLICKS the operation and then answers the confirmation; Signum's
  `consumeConfirmation` branch never clicks. `delete` answers `yes` on the message modal rather than
  `OkWaitClosedAsync`, whose `.sf-entity-button.sf-ok-button` a message modal does not have.
- `operationIsDisabled` reads `aria-disabled`: a contextual operation is an `<a>`, which has no disabled state.
- `MenuItemProxy.waitCounter(null)` returns after the badge is gone (Signum falls through and then waits
  for it to be visible).
- Everything that opens a search modal / page takes the query (`quickLinkClickSearch(key, Query)`,
  `clickAsSearchPage(Query)`, `okWaitSearchModal(Query)`), since the proxies are typed on it.
- `SelectorModalProxy.select` takes a `Type` (button `name` = clean name), a `Lite` (its key) or a string
  (the `name`, else the visible text — the older behaviour); `MessageModalProxy.click(name)` IS
  `ClickCloseAsync` and buttons are addressed by `name`, not by the `sf-yes-button` class.
- `FrameModalProxy` extends `EntityButtonContainer`, not `ModalProxy` (single inheritance), so it does
  NOT inherit `okWaitFrameModal` / `okWaitSearchModal` / `okWaitClosedCapture`; it keeps its own `ok()` /
  `cancel()` and gained `waitForClose()` / `delete(op)`.
- `ResultTableProxy` gets its `SearchControlProxy` as an optional third constructor argument instead of
  Signum's required second one.
