// PORT (Signum.React/Finder.tsx, copy-and-fix): ported deps are retargeted to altea paths.
//
// This file was written AHEAD of the UI layers it talks to, and said so — "the UI is un-commented as
// SearchControl/Lines/Operations land". All three landed. What is still commented out here is therefore
// WORK, not waiting, and each marker below says which of two things it is:
//
//   TODO(port)   — something Signum does that altea does not do YET.
//   DIVERGENCE   — something altea deliberately does differently, and always will.
//
// The distinction earns its keep: a TODO that cannot come true trains a reader to skip the ones that can,
// and two of these had been sitting here as TODOs for differences that are permanent.
import * as React from "react";
import { type RouteObject } from 'react-router'
// TODO(port): the date / duration PARSE + FORMAT helpers this file's filter-value handling wants.
// NOT an import to restore: luxon is a recorded non-goal and `Temporal` is the substrate (CLAUDE.md), so
// this is writing them against Temporal. `Finder.API.executeQuerySplitTimeSeries` is the shape to follow —
// it needed the same and got `data/dynamicQuery/timeSeriesDates`.
import * as AppContext from "./AppContext"
import { Navigator } from "./Navigator"
import { Dic, classes, isNumber, isPromise, softCast } from '../data/globals'
import { ajaxGet, ajaxPost } from './Services';

import type {
  FindOptions,
  FindOptionsParsed, FilterOption, FilterOptionParsed, OrderOptionParsed,
  ColumnOption, ColumnOptionParsed,
  OrderOption, ModalFindOptions,
  FilterGroupOptionParsed, FilterConditionOptionParsed, FilterGroupOption,
  FilterConditionOption, PinnedFilter,
  ModalFindOptionsMany, FetchOptions, TypedResultsOptions, ResultObject,
} from './FindOptions';
import type {
  QueryValueRequest, QueryRequest, QueryEntitiesRequest, Pagination,
  ResultTable, ResultRow, FilterRequest, OrderRequest,
  FilterGroupRequest, FilterConditionRequest, SystemTime,
} from '../data/dynamicQuery/queryRequest';
import {
  isList, isPair, type ColumnOptionsModeKeys, toPinnedFilterParsed, isActive, canSplitValue,
  getFilterOperations, isFilterGroup, isFilterCondition, isGroupList, toColumnOption, parseDateFilterValue,
} from './FindOptions';
// DIVERGENCE: there is no QueryDescription DTO. altea builds the token tree in the BROWSER from registered
// entity metadata (`getQueryRoot` / `getSubTokens`), so `QueryDescriptionDTO` / `QueryTokenWithoutParent`
// have no counterpart and never will — see the CLAUDE.md bullet.
import { completeToken, QueryToken, SubTokensOptions, type Writable } from './QueryToken';
import { getSubTokens as generateSubTokens, SubTokensOptionsAll, setImplementedByAllTypesProvider, stripLegacyRootPrefix, appendLegacyValueField, valueFieldSubToken } from '../data/dynamicQuery/tokens/queryToken';
import { getRegisteredTypes, isEntityType } from '../data/registration';
import { Metadata } from '../data/metadata';
import { getKey } from '../data/dynamicQuery/queryUtils';
import { reflectionDefaultColumns } from '../data/dynamicQuery/defaultColumns';
import { RootToken } from '../data/dynamicQuery/tokens/rootToken';
import { parentTokenKey, splitTokenKey } from '../data/dynamicQuery/tokens/tokenKey';
import { JavascriptMessage, SearchMessage } from '../data/uiMessages';
import Notify, { type NotifyOptions } from './Frames/Notify';
import { QueryTokenString } from './QueryTokenString';

import { FilterOperation, PinnedFilterActive } from '../data/dynamicQueries'; // numeric companions, for wire-ordinal encode/decode
import type { FilterOperationKeys, FilterGroupOperationKeys, PinnedFilterActiveKeys, FilterTypeKeys, PaginationModeKeys, OrderTypeKeys } from '../data/dynamicQueries';
import { timeSeriesDates } from '../data/dynamicQuery/timeSeriesDates';

import { Entity, BaseEntity, EmbeddedEntity, ModelEntity, type Type } from '../data/entity';
import type { Quoted } from 'quote-transformer/quoted';
import { expressionKeyOf } from '../data/lambdaMembers';
import { Lite } from '../data/lite';
// DIVERGENCE: Signum's free helpers are METHODS here — `toLite`→`e.toLite()`, `liteKey`→`l.key()`,
// `parseLite`→`Lite.parse`, `is`→`.is()`, `isLite`/`isEntity`/`isModifiableEntity`→`instanceof`;
// `MListElement`/`isMListElement` are gone with MList. `SearchMessage` / `JavascriptMessage` DO exist —
// `data/uiMessages` — and this file imports both.
import { TypeEntity } from '../data/typeEntity';
import { QueryEntity } from '../data/queryEntity';

import {
  getQueryKey, isQueryDefined, getTypeName, getTypeInfo, tryGetTypeInfo, getKindOfType,
  type PseudoType,
} from './Reflection';
import { isNumberType, toNumberFormat } from './numberFormat';
import { Enum } from '../data/enum';
import { Temporal } from '../data/basics';
import { TypeInfo, TypeReference } from '../data/reflection';
import { PropertyRoute, usingLegacyPropertyPaths } from '../data/propertyRoute';
import type { FieldInfo } from '../data/reflection';
// TODO(port): of the formatter layer this once listed whole, four are still missing — `getEnumInfo`,
// `onReloadTypesActions`, `toFormatWithFixes`, and the luxon format helpers (see the Temporal note above).
// `toNumberFormat` and `numberLimits` LANDED in `./numberFormat` (the first is imported below); `isDecimalType` is
// a divergence rather than a gap (see `getSimpleTypeNiceName`).

// TODO(port): SearchControl HAS landed — `EntityLink`, `SearchControlLoaded` (with its
// `SearchControlMobileOptions` / `ColumnParsed`), `clearContextualItems` and `clearManualSubTokens` all
// exist. Un-commenting these four imports and the code that wants them is the remaining work; they are
// left out only so this file does not import a UI it has no live caller for yet.
// import EntityLink from './SearchControl/EntityLink';
// import SearchControlLoaded, { SearchControlMobileOptions, ColumnParsed } from './SearchControl/SearchControlLoaded';
// import { clearContextualItems } from "./SearchControl/ContextualItems";
// import { clearManualSubTokens } from "./SearchControl/QueryTokenBuilder";
import { ImportComponent } from './ImportComponent';
// TODO(port): Lines HAS landed (`client/Lines/`), so this is the same un-commenting as above. Note
// `TypeContext` is imported from its own module here and always will be — it is not part of Lines in altea.
// import { EntityBaseController, EntityLine, FormGroup } from "./Lines";
import { TypeContext, type ButtonBarElement } from "./TypeContext";
import { useAPI, type APIHookOptions } from "./Hooks";
import { QueryString } from "./QueryString";
// TODO(port): of this list only TWO are still missing — `similarToken` (there is no `client/Search`) and
// `Components/ProgressBar` (each consumer keeps a local one; see @altea/altea-machine-learning). Everything
// else landed: FontAwesomeIcon, Components/Typeahead, FinderRules, Operations, Frames/Notify,
// Exceptions/Exception — and this file already imports FinderRules and Notify.
// import { similarToken } from "./Search";
// import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { type BsSize } from "./Components";
import { CollectionMessage } from '../data/dynamicQueries';
import { QueryTokenMessage } from '../data/dynamicQueries';
// import { TextHighlighter } from "./Components/Typeahead";
// The default filter-value editors + the Type.token/querySettings statics, imported LAST so Finder's own
// module graph (Navigator, Lines-free helpers) evaluates first: FinderRules pulls in the UI Lines, which
// import Finder back — safe because they only touch Finder inside render-time functions. This makes both
// implicit on `import { Finder }` (no side-effect imports needed in the app's startup).
import "./EntityTypeApi";
import "./TokenCache"; // side-effect: initTokenCache() wires the ASYNC server-only token source
                        // (extensions/manual/ops). Without it getSubTokens returns local tokens only,
                        // so registered-expression tokens (e.g. Order.totalPrice) never reach the client.
import { initFormatRules, initEntityFormatRules, initQuickFilterRules, initFilterValueFormatRules as defaultFilterValueFormatRules } from "./FinderRules";
import type SearchControlLoaded from "./SearchControl/SearchControlLoaded";
// import { Operations } from "./Operations";
// import ProgressBar from "./Components/ProgressBar";
// import Exception from "./Exceptions/Exception";

// altea: Finder's per-user client state slice. Signum kept querySettings / queryDescriptionCache as
// module-level vars reset through AppContext.clearSettingsActions; altea stores them in
// AppContext.clientState (see IClientState) so a single newClientState() on login resets everything.
interface FinderClientState {
  querySettings: { [queryKey: string]: Finder.QuerySettings };
  // By DECLARING type (the class, or the enum object — the key the server's ExpressionContainer uses),
  // then extension key: two types may each declare an expression of the same key.
  expressionSettings?: Map<object, Map<string, Finder.ExpressionSettings>>;
}
// The four cell/filter RULE lists + the per-property formatter map (see Finder.rulesState). Kept as its own
// slice because it is SEEDED from FinderRules on first read, where querySettings starts empty.
interface FinderRulesClientState {
  formatRules: Finder.FormatRule[];
  entityFormatRules: Finder.EntityFormatRule[];
  quickFilterRules: Finder.QuickFilterRule[];
  filterValueFormatRules: Finder.FilterValueFormatter[];
  registeredPropertyFormatters: { [typeAndProperty: string]: Finder.CellFormatter };
}
declare module "./AppContext" {
  interface IClientState {
    finder?: FinderClientState;
    finderRules?: FinderRulesClientState;
    finderButtonBar?: ((ctx: any) => ButtonBarElement | undefined)[];
    finderNoResultMessage?: ((searchControl: SearchControlLoaded) => React.ReactElement | string | undefined)[];
    searchPageRenderTitle?: ((scl: any, defaultTitle: React.ReactNode) => React.ReactNode | undefined)[];
    searchPageTitleElements?: ((scl: any) => React.ReactNode)[];
  }
}

// TODO(port): `ViewPromise`, `SearchControlMobileOptions` and `ColumnParsed` are aliased to `any` to keep
// the QuerySettings / formatter surface compiling — and all three EXIST now, the first in
// `./EntitySettings`, the other two in `./SearchControl/SearchControlLoaded`.
//
// Nothing structural is in the way: this file already takes `SearchControlLoaded` itself as an `import
// type` above, and a type-only import is erased, so it closes no cycle. These are simply left over. Each
// has exactly one consumer below — `getViewPromise`, `mobileOptions`, `CellFormatter` — so swapping them
// is three imports and three signatures.
//
// DIVERGENCE, not a gap: `ModifiableEntity` is altea's `BaseEntity`, and stays an alias.
type ModifiableEntity = BaseEntity;
type ViewPromise<T = any> = any;
type SearchControlMobileOptions = any;
type ColumnParsed = any;

// The CLIENT's source of "which concrete types could an @implementedByAll reference hold" — the
// counterpart of `QueryLogic.getImplementedByAllTypes`, which reads `Schema.Tables.Keys` and so exists only
// on the server. Signum needs no client half: its token tree is a server-built QueryDescription, while
// altea generates sub-tokens in the browser (`getSubTokens`) — so without this the implementedByAll branch
// found no provider and returned NOTHING, leaving every such reference with an empty sub-token list. That is
// `ProcessEntity.data`, `OperationLogEntity.target`, `ViewLogEntity.target`, `AlertEntity.target`, …: their
// column chooser offered nothing under the field, and a `.cast(X)` filter could not resolve at all
// (surfaced by @altea/altea-printing's panel, whose Signum original filters `Data.(PrintPackage)`).
//
// The registry is the reflected type list narrowed by the metadata blob's `kind`, which is "Entity" exactly
// for a persisted type — so a model, an embedded, an enum and a symbol container are all excluded, as they
// are from the server's table list. A type the role cannot read has no entry at all, so it drops out here
// too: the picker offers what the user could actually open. An abstract base ships as "Entity" as well, so
// only an `@entity` (one with an entityKind) counts.
setImplementedByAllTypesProvider(cleanTypeCtor =>
  getRegisteredTypes().filter(isEntityType).filter(ctor =>
    (ctor === cleanTypeCtor || ctor.prototype instanceof cleanTypeCtor)
    && tryGetTypeInfo(ctor)?.entityKind != undefined
    && Metadata.tryType(ctor.name)?.kind === "Entity"));

export namespace Finder {

  // Lazily initialise + return Finder's slice of the per-user client state.
  function state(): FinderClientState {
    return AppContext.clientState.finder ??= { querySettings: {} };
  }

  /** Finder's query settings, keyed by query key (stored in AppContext.clientState). */
  export function querySettings(): { [queryKey: string]: QuerySettings } {
    return state().querySettings;
  }

  export function clearQuerySettings(): void {
    state().querySettings = {};
  }

  export function start(options: { routes: RouteObject[] }): void {
    options.routes.push({ path: "/find/:queryName", element: <ImportComponent onImport={() => Options.getSearchPage()} /> });
    // altea divergence: no clearSettingsActions — all module state resets via AppContext.newClientState()
    // (see IClientState). Signum registered clearContextualItems / clearQuerySettings /
    // clearQueryDescriptionCache / clearManualSubTokens / ButtonBarQuery.clearButtonBarElements /
    // resetFormatRules / cleanSearchPageTitleOptions here + onReloadTypesActions.push(clearQueryDescriptionCache).
  }

  export function addSettings(...settings: QuerySettings[]): void {
    settings.forEach(s => Dic.addOrThrow(state().querySettings, getQueryKey(s.queryName), s));
  }

  /**
   * UI settings for a REGISTERED EXPRESSION (an extension token: `OperationLogs`, `Notes`, `Alerts`), by
   * the type it is registered on and its key. altea-only: Signum's client asks the server for sub-tokens, so it never had one; altea
   * builds them from the metadata blob (TokenCache, which reads these), so this is where their visibility is decided.
   * UI only — the server still resolves the token, so a saved query naming it keeps working.
   */
  export interface ExpressionSettings {
    /**
     * The type the expression is registered on — or a BASE of it, which then covers an expression of
     * that key registered on any of its subtypes. A class (entity, embedded, model) or an enum object.
     */
    type: Function | object;
    key: string;
    /**
     * Which of the types the expression reaches it is offered on — for one registered on `Entity` that
     * only belongs on some: `ti => isNotPart(ti)`. Judged against the token's own (concrete) type.
     */
    isVisibleForType?: (ti: TypeInfo) => boolean;
  }

  /**
   * `addExpressionSettings(Entity, e => e.operationLogs!(), { isVisibleForType: isNotPart })` — the same
   * (type, lambda) a server registration names, so the key is derived the same way (`expressionKeyOf`).
   */
  export function addExpressionSettings<T extends BaseEntity>(type: Type<T>, lambda: Quoted<(e: T) => unknown>,
    options: Omit<ExpressionSettings, "type" | "key">): void {
    const key = expressionKeyOf(lambda);
    const byType = state().expressionSettings ??= new Map();
    let byKey = byType.get(type);
    if (byKey == undefined) byType.set(type, byKey = new Map());
    if (byKey.has(key))
      throw new Error(`Expression settings for '${key}' on ${type.name} are already registered`);
    byKey.set(key, { ...options, type, key });
  }

  /**
   * Whether the UI offers the expression `lambda` names on `type` — its settings' `isVisibleForType`, as
   * TokenCache applies it to the token list. For code that addresses the token directly (a column, a
   * filter) and must not name one the type does not offer.
   */
  export function isExpressionVisible<T extends BaseEntity>(type: Type<T>, lambda: Quoted<(e: T) => unknown>): boolean {
    const visible = getExpressionSettings(type, expressionKeyOf(lambda))?.isVisibleForType;
    const ti = tryGetTypeInfo(type);
    return visible == undefined || ti == undefined || visible(ti);
  }

  /**
   * The settings of the expression `key` DECLARED on `declaringType`: the ones registered for that type,
   * else for the nearest base of it that has some (an enum has no base).
   */
  export function getExpressionSettings(declaringType: Function | object, key: string): ExpressionSettings | undefined {
    const byType = state().expressionSettings;
    if (byType == undefined)
      return undefined;
    if (typeof declaringType !== "function")
      return byType.get(declaringType)?.get(key);
    for (let c: Function | undefined = declaringType; c != undefined && c !== Object; c = Object.getPrototypeOf(c)) {
      const found = byType.get(c)?.get(key);
      if (found != undefined)
        return found;
    }
    return undefined;
  }

  export function pinnedSearchFilter(): FilterGroupOption;
  export function pinnedSearchFilter<T extends Entity>(type: Type<T>, ...tokens: ((t: QueryTokenString<T>) => (QueryTokenString<any> | FilterConditionOption))[]): FilterGroupOption;
  export function pinnedSearchFilter<T extends Entity>(type?: Type<T>, ...tokens: ((t: QueryTokenString<T>) => (QueryTokenString<any> | FilterConditionOption))[]): FilterGroupOption {
    if (type == null)
      return filterGroupSearch();

    return {
      groupOperation: "Or",
      pinned: { splitValue: true },
      filters: tokens.map(t => {
        var res = t(new QueryTokenString<T>("")); // altea: Type<T> (bare ctor) carries no statics; token() ignores `this` and just news up a root QueryTokenString

        if (res instanceof QueryTokenString)
          return { token: res, operation: "Contains" } as FilterConditionOption;

        return res;
      })
    };
  }

  // The pinned "Search" OR-group: pinned + split-value so one search box drives every inner filter.
  // Defaults to a case-insensitive Contains over the row's ToString plus an exact Id match; pass
  // `filters` to search a custom set of tokens instead. altea: rootless token keys ("ToString"/"Id",
  // NOT Signum's "Entity.ToString"/"Entity.Id" — the root key is "", so the Signum keys don't resolve
  // and would reject parseFindOptions).
  export function filterGroupSearch(filters?: FilterOption[]): FilterGroupOption {
    return {
      groupOperation: "Or",
      pinned: { label: SearchMessage.Search.niceToString(), splitValue: true, active: "WhenHasValue" },
      filters: filters ?? [
        { token: "ToString", operation: "Contains" },
        { token: "Id", operation: "EqualTo" },
      ]
    };
  }

  export function getSettings(queryName: PseudoType): QuerySettings | undefined {
    return state().querySettings[getQueryKey(queryName)];
  }

  export function getOrAddSettings(queryName: PseudoType): QuerySettings {
    const qs = state().querySettings;
    return qs[getQueryKey(queryName)] ?? (qs[getQueryKey(queryName)] = { queryName: queryName });
  }

  export const isFindableEvent: Array<(queryKey: string, fullScreen: boolean, context?: Lite<Entity>) => boolean> = [];

  export function isFindable(queryName: PseudoType, fullScreen: boolean, context?: Lite<Entity>): boolean {

    if (!isQueryDefined(queryName))
      return false;

    const queryKey = getQueryKey(queryName);

    return isFindableEvent.every(f => f(queryKey, fullScreen, context));
  }

  // ALTEA STUB: `find` opens the search modal, which needs the SearchControl / SearchModal layer
  // (not ported yet). The entity Lines (EntityBase find button) reference it, so it must exist and
  // typecheck; it throws at runtime until SearchControl lands. Restore the real body (commented
  // below) once Options.getSearchModal + SearchModal are ported.
  export function find<T extends Entity = Entity>(findOptions: FindOptions<T>, modalOptions?: ModalFindOptions): Promise<Lite<T> | undefined>;
  export function find<T extends Entity>(type: Type<T>, modalOptions?: ModalFindOptions): Promise<Lite<T> | undefined>;
  export function find(obj: FindOptions | Type<any>, modalOptions?: ModalFindOptions): Promise<Lite<Entity> | undefined> {
    const fo = (obj as FindOptions).queryName ? obj as FindOptions : { queryName: obj as Type<any> } as FindOptions;
    if (fo.groupResults)
      throw new Error("Use findRow instead");
    // TODO(port): the `qs.onFind` override and the autoSelectIfOne / autoSkipIfZero fast paths — Signum's
    // full version is commented out below. UNBLOCKED: the `fetchLites` shape it was waiting on exists
    // (`Finder.API.fetchLites`).
    return Options.getSearchModal().then(m => m.default.open(fo, modalOptions)).then(a => a?.row.entity);
  }

  // The multi-select twin of `find`, over the same ported SearchModal — it no longer throws, and no longer
  // needs to: the entity-list Lines that call it are live.
  export function findMany<T extends Entity = Entity>(findOptions: FindOptions<T>, modalOptions?: ModalFindOptionsMany): Promise<Lite<T>[] | undefined>;
  export function findMany<T extends Entity>(type: Type<T>, modalOptions?: ModalFindOptionsMany): Promise<Lite<T>[] | undefined>;
  export function findMany(findOptions: FindOptions | Type<any>, modalOptions?: ModalFindOptionsMany): Promise<Lite<Entity>[] | undefined> {
    const fo = (findOptions as FindOptions).queryName ? findOptions as FindOptions : { queryName: findOptions as Type<any> } as FindOptions;
    // TODO(port): the `qs.onFindMany` override, as on `find` above.
    return Options.getSearchModal().then(m => m.default.openMany(fo, modalOptions)).then(a => a?.rows.map(r => r.entity!));
  }

  /**
   * Signum's `findRow` — like `find`, but returns the picked RESULT ROW (and the search control that
   * produced it) instead of its Lite. Needed whenever the row has no entity to return: a GROUPED result,
   * or a query whose rows do not come from the database at all (the Microsoft Graph directory queries in
   * @altea/altea-auth-azuread read their columns straight off the row).
   */
  export function findRow(fo: FindOptions, modalOptions?: ModalFindOptions): Promise<{ row: ResultRow, searchControl: SearchControlLoaded } | undefined> {
    return Options.getSearchModal().then(m => m.default.open(fo, modalOptions));
  }

  /** Signum's `findManyRows` — the multi-select twin of `findRow`. */
  export function findManyRows(fo: FindOptions, modalOptions?: ModalFindOptionsMany): Promise<{ rows: ResultRow[], searchControl: SearchControlLoaded } | undefined> {
    return Options.getSearchModal().then(m => m.default.openMany(fo, modalOptions));
  }
  //
  //   export function find<T extends Entity = Entity>(findOptions: FindOptions<T>, modalOptions?: ModalFindOptions): Promise<Lite<T> | undefined>;
  //   export function find<T extends Entity>(type: Type<T>, modalOptions?: ModalFindOptions): Promise<Lite<T> | undefined>;
  //   export function find(obj: FindOptions | Type<any>, modalOptions?: ModalFindOptions): Promise<Lite<Entity> | undefined> {
  // 
  //     const fo = (obj as FindOptions).queryName ? obj as FindOptions :
  //       { queryName: obj as Type<any> } as FindOptions;
  // 
  //     if (fo.groupResults)
  //       throw new Error("Use findRow instead");
  // 
  //     var qs = getSettings(fo.queryName);
  //     if (qs?.onFind && !(modalOptions?.useDefaultBehaviour))
  //       return qs.onFind(fo, modalOptions);
  // 
  //     return defaultFind(fo, modalOptions);
  //   }
  // 
  //   export function defaultFind(fo: FindOptions, modalOptions?: ModalFindOptions): Promise<Lite<Entity> | undefined> {
  //     let getPromiseSearchModal: () => Promise<Lite<Entity> | undefined> = () => Options.getSearchModal()
  //       .then(a => a.default.open(fo, modalOptions))
  //       .then(a => a?.row.entity);
  // 
  //     if (modalOptions?.autoSelectIfOne || modalOptions?.autoSkipIfZero)
  //       return fetchLites({ queryName: fo.queryName, filterOptions: fo.filterOptions ?? [], orderOptions: fo.orderOptions ?? [], count: 2 })
  //         .then(data => {
  //           if (data.length == 1 && modalOptions?.autoSelectIfOne)
  //             return Promise.resolve(data[0]);
  // 
  //           if (data.length == 0 && modalOptions?.autoSkipIfZero)
  //             return Promise.resolve(undefined);
  // 
  //           return getPromiseSearchModal();
  //         });
  // 
  //     return getPromiseSearchModal();
  //   }

  export const Options = {
    // BOTH are ported. The dynamic `import()` is not a stub: it is what avoids a Finder↔SearchModal
    // module-init cycle, and the page is loaded the same way for the same reason.
    getSearchPage(): Promise<typeof import('./SearchControl/SearchPage')> { return import('./SearchControl/SearchPage'); },
    getSearchModal(): Promise<typeof import('./SearchControl/SearchModal')> { return import('./SearchControl/SearchModal'); },

    /** Extension point to override the leading content of the search page title. Used by SearchPage. */
    // TODO(port): typed as `any` rather than `SearchControlLoaded`, which now exists — see the alias note
    // at the top of the file for why the import is not taken.
    // Both title extension points are clientState-backed for the same reason as the rule lists above
    // (Signum clears them in `cleanSearchPageTitleOptions`); they are functions, not arrays, so a reset
    // reaches them.
    onSearchPageRenderTitle: (): ((scl: any, defaultTitle: React.ReactNode) => React.ReactNode | undefined)[] =>
      AppContext.clientState.searchPageRenderTitle ??= [],
    /** Extension point to render extra elements on the right of the search page title. */
    onSearchPageTitleElements: (): ((scl: any) => React.ReactNode)[] =>
      AppContext.clientState.searchPageTitleElements ??= [],

    entityColumnHeader: (() => "") as () => React.ReactElement | string | null | undefined,

    // ALTEA: qt.type is a TypeReference; isState reads the enum's name off it.
    // TODO(port): the DateOnly-vs-DateTime distinction Signum makes here, which needs the format/route layer.
    tokenCanSetPropery: (qt: QueryToken): boolean =>
      qt.filterType == "Lite" && qt.key != "Entity" ||
      qt.filterType == "Enum" && !Options.isState(qt.type),

    isState: (t: TypeReference): boolean => t.getEnum() != null && (t.getTypeName() ?? "").endsWith("State"),

    defaultPagination: {
      mode: "Paginate",
      elementsPerPage: 20,
      currentPage: 1,
    } as Pagination,
  };

  // export function findRow(fo: FindOptions, modalOptions?: ModalFindOptions): Promise<{ row: ResultRow, searchControl: SearchControlLoaded } | undefined> {

  //   var qs = getSettings(fo.queryName);
  // 
  //     return Options.getSearchModal()
  //       .then(a => a.default.open(fo, modalOptions));
  //   }
  // 
  // 
  //   export function findMany<T extends Entity>(findOptions: FindOptions<T>, modalOptions?: ModalFindOptionsMany): Promise<Lite<T>[] | undefined>;
  //   export function findMany<T extends Entity>(type: Type<T>, modalOptions?: ModalFindOptionsMany): Promise<Lite<T>[] | undefined>;
  //   export function findMany(findOptions: FindOptions | Type<any>, modalOptions?: ModalFindOptionsMany): Promise<Lite<Entity>[] | undefined> {
  // 
  //     const fo = (findOptions as FindOptions).queryName ? findOptions as FindOptions :
  //       { queryName: findOptions as Type<any> } as FindOptions;
  // 
  // 
  //     var qs = getSettings(fo.queryName);
  //     if (qs?.onFindMany && !(modalOptions?.useDefaultBehaviour))
  //       return qs.onFindMany(fo, modalOptions);
  // 
  //     return defaultFindMany(fo, modalOptions);
  //   }
  // 
  //   export function defaultFindMany(fo: FindOptions, modalOptions?: ModalFindOptionsMany): Promise<Lite<Entity>[] | undefined> {
  //     let getPromiseSearchModal: () => Promise<Lite<Entity>[] | undefined> = () => Options.getSearchModal()
  //       .then(SearchModal => SearchModal.default.openMany(fo, modalOptions))
  //       .then(pair => {
  //         if (!pair)
  //           return undefined;
  // 
  //         const sc = pair.searchControl!;
  // 
  //         if (sc.props.findOptions.groupResults)
  //           return sc.getGroupedSelectedEntities();
  // 
  //         return pair.rows.map(a => a.entity!);
  //       });
  // 
  //     if (modalOptions?.autoSelectIfOne || modalOptions?.autoSkipIfZero)
  //       return fetchLites({ queryName: fo.queryName, filterOptions: fo.filterOptions || [], orderOptions: fo.orderOptions || [], count: 2 })
  //         .then(data => {
  //           if (data.length == 1 && modalOptions?.autoSelectIfOne)
  //             return Promise.resolve(data);
  // 
  //           if (data.length == 0 && modalOptions?.autoSkipIfZero)
  //             return Promise.resolve(data);
  // 
  //           return getPromiseSearchModal();
  //         });
  // 
  //     return getPromiseSearchModal();
  //   }
  // 
  //   export function findManyRows(fo: FindOptions, modalOptions?: ModalFindOptionsMany): Promise<{ rows: ResultRow[], searchControl: SearchControlLoaded } | undefined> {
  // 
  //     var qs = getSettings(fo.queryName);
  // 
  //     return Options.getSearchModal()
  //       .then(a => a.default.openMany(fo, modalOptions));
  //   }
  // 
  export function exploreWindowsOpen(findOptions: FindOptions, e: React.MouseEvent<any>): void {
    e.preventDefault();
    if (e.ctrlKey || e.button == 1)
      window.open(AppContext.toAbsoluteUrl(findOptionsPath(findOptions)));
    else
      explore(findOptions);
  }

  export function explore(findOptions: FindOptions, modalOptions?: ModalFindOptions): Promise<void> {

    var qs = getSettings(findOptions.queryName);
    if (qs?.onExplore && !(modalOptions?.useDefaultBehaviour))
      return qs.onExplore(findOptions, modalOptions);

    return Options.getSearchModal()
      .then(a => a.default.explore(findOptions, modalOptions));
  }

  export function findOptionsPath(fo: FindOptions, extra?: any): string {

    const query = findOptionsPathQuery(fo, extra);
    var strQuery = QueryString.stringify(query);

    return "/find/" + getQueryKey(fo.queryName) + (strQuery ? ("?" + strQuery) : "");
  }

  export function findOptionsPathQuery(fo: FindOptions, extra?: any): any {
    fo = autoRemoveTrivialColumns(fo);

    const query = {
      groupResults: fo.groupResults || undefined,
      idf: fo.includeDefaultFilters,
      columnMode: (!fo.columnOptionsMode || fo.columnOptionsMode == "Add" as ColumnOptionsModeKeys) ? undefined : fo.columnOptionsMode,
      paginationMode: fo.pagination && fo.pagination.mode,
      elementsPerPage: fo.pagination && fo.pagination.elementsPerPage,
      currentPage: fo.pagination && fo.pagination.currentPage,
      systemTimeMode: fo.systemTime?.mode,
      systemTimeJoinMode: fo.systemTime?.joinMode,
      systemTimeStartDate: fo.systemTime?.startDate,
      systemTimeEndDate: fo.systemTime?.endDate,
      timeSeriesStep: fo.systemTime?.timeSeriesStep,
      timeSeriesUnit: fo.systemTime?.timeSeriesUnit,
      timeSeriesMaxRowsPerStep: fo.systemTime?.timeSeriesMaxRowsPerStep,
      splitQueries: fo.systemTime?.splitQueries,
      ...extra
    };

    Encoder.encodeFilters(query, fo.filterOptions?.notNull());
    Encoder.encodeOrders(query, fo.orderOptions?.notNull());
    Encoder.encodeColumns(query, fo.columnOptions?.notNull().map(toColumnOption));

    return query;
  }

  export function getTypeNiceName(rt: TypeReference): string {

    const tis = rt.typeInfos();
    const niceName = tis.length > 0
      ? tis.map(ti => ti.getNiceName()).joinComma(CollectionMessage.Or.niceToString())
      : getSimpleTypeNiceName(rt.getTypeName() ?? ""); // value/enum column (no TypeInfo)

    return rt.array ? QueryTokenMessage.ListOf0.niceToString(niceName) : niceName;
  }

  export function getSimpleTypeNiceName(name: string): string {

    // DIVERGENCE: there is no `isDecimalType`, because there is no separate decimal TYPE NAME — `Number`
    // covers it, and the int/long/decimal split lives in `subTypeName` (see `numberFormat`).
    if (isNumberType(name))
      return QueryTokenMessage.Number.niceToString();

    switch (name) {
      case "string":
      case "Guid":
        return QueryTokenMessage.Text.niceToString();
      case "Date": return QueryTokenMessage.Date.niceToString();
      case "DateTime": return QueryTokenMessage.DateTime.niceToString();
      case "DateTimeOffset": return QueryTokenMessage.DateTimeOffset.niceToString();
      case "boolean": return QueryTokenMessage.Check.niceToString();
    }

    return name;
  }


  export function parseFindOptionsPath(queryName: PseudoType, query: any): FindOptions {

    const result: FindOptions = {
      queryName: queryName,
      groupResults: parseBoolean(query.groupResults),
      includeDefaultFilters: parseBoolean(query.idf),
      filterOptions: Decoder.decodeFilters(query),
      orderOptions: Decoder.decodeOrders(query),
      columnOptions: Decoder.decodeColumns(query),
      columnOptionsMode: query.columnMode == undefined ? "Add" : query.columnMode,
      pagination: query.paginationMode && {
        mode: query.paginationMode,
        elementsPerPage: query.elementsPerPage,
        currentPage: query.currentPage,
      } as Pagination,
      systemTime: query.systemTimeMode && {
        mode: query.systemTimeMode,
        joinMode: query.systemTimeJoinMode,
        startDate: query.systemTimeStartDate,
        endDate: query.systemTimeEndDate,
        timeSeriesUnit: query.timeSeriesUnit,
        timeSeriesStep: query.timeSeriesStep && parseInt(query.timeSeriesStep),
        timeSeriesMaxRowsPerStep: query.timeSeriesMaxRowsPerStep && parseInt(query.timeSeriesMaxRowsPerStep),
        splitQueries: Boolean(query.splitQueries),
      }
    };

    return Dic.simplify(result)!;
  }

  export function getDefaultColumns(queryToken: QueryToken): QueryToken[] {
    const qs = getSettings(getKey(queryToken.queryName));
    if (qs?.defaultColumns != null && qs.defaultColumns.length > 0)
      return qs.defaultColumns
        .map(c => resolveColumnToken(queryToken, typeof c === "string" ? c : c.toString()))
        .filter((t): t is QueryToken => t != null);

    // The reflection-derived fallback lives in the DATA layer (data/dynamicQuery/defaultColumns), because
    // the SERVER needs the same list to resolve a stored UserQuery's ColumnsMode. Only the
    // `querySettings.defaultColumns` override above is client-side configuration.
    return reflectionDefaultColumns(queryToken);
  }

  // Resolve a (possibly dotted) column key to a sub-token, matching keys CASE-INSENSITIVELY. Token keys
  // and `Type.token` strings agree now — both PascalCase, Signum's spelling — but a key written before
  // they did (a camelCase `defaultColumns` literal, a token stored in an asset) must still resolve.
  // Returns undefined if any segment is unknown.
  function resolveColumnToken(root: QueryToken, key: string): QueryToken | undefined {
    let cur: QueryToken | undefined = root;
    for (const part of key.split(".")) {
      cur = cur!.subTokens(SubTokensOptionsAll).find(t => t.key.toLowerCase() === part.toLowerCase());
      if (cur == null) return undefined;
    }
    return cur;
  }

  // The default columns as raw token-key STRINGS — the list both mergeColumns (forward: add them on parse)
  // and smartColumns (reverse: recognise them so they aren't re-serialised) work against. An explicit
  // `qs.defaultColumns` may reference a SERVER-only token — a registered expression such as Order.totalPrice
  // — which the client can't resolve synchronously (extension tokens are fetched async). getDefaultColumns'
  // sync resolution would silently DROP it, so for the explicit case keep the keys as-is: they survive here
  // and are resolved by the async TokenCompleter. Only the auto-derived fallback needs resolved tokens (to
  // pick the entity's first N declared fields). Keys are compared case-insensitively downstream — see
  // resolveColumnToken.
  export function getDefaultColumnKeys(queryToken: QueryToken): string[] {
    const qs = getSettings(getKey(queryToken.queryName));
    return qs?.defaultColumns != null && qs.defaultColumns.length > 0
      ? qs.defaultColumns.map(c => c.toString())
      : getDefaultColumns(queryToken).map(cd => cd.fullKey());
  }

  export function mergeColumns(queryToken: QueryToken, mode: ColumnOptionsModeKeys, columnOptions: ColumnOption[]): ColumnOption[] {

    const columns: string[] = getDefaultColumnKeys(queryToken);

    switch (mode) {
      case "Add":
        return columns.map(key => softCast<ColumnOption>({ token: key }))
          .concat(columnOptions);

      case "InsertStart":
        return columnOptions
          .concat(columns.map(key => softCast<ColumnOption>({ token: key })));

      case "Remove":
        // Case-insensitive + toString: both sides are PascalCase now, but a default column key written
        // before that (or read out of a stored asset) may not be — see resolveColumnToken. A
        // case-sensitive `==` would then silently no-op autoRemoveTrivialColumns (drop a column that is
        // EqualTo-filtered).
        return columns.filter(key => !columnOptions.some(a => a.token.toString().toLowerCase() == key.toLowerCase()))
          .map(key => softCast<ColumnOption>({ token: key }));

      case "ReplaceAll":
        return columnOptions;

      case "ReplaceOrAdd": {
        var original = columns.map(key => softCast<ColumnOption>({ token: key }));
        columnOptions.forEach(toReplaceOrAdd => {
          var index = original.findIndex(co => co.token.toString() == toReplaceOrAdd.token.toString());
          if (index != -1)
            original[index] = toReplaceOrAdd;
          else
            original.push(toReplaceOrAdd);
        });
        return original;
      }
      default: throw new Error("Unexpected column mode");
    }
  }

  export function smartColumns(current: ColumnOptionParsed[], queryToken: QueryToken): { mode: ColumnOptionsModeKeys; columns: ColumnOption[] } {

    // Compare against the default column KEYS (strings), NOT sync-resolved tokens — so a SERVER-only default
    // column (e.g. Order.totalPrice, which getDefaultColumns would drop during sync resolution) is matched
    // by key and NOT re-serialised as a user addition. Keys compared case-insensitively (camelCase field
    // tokens vs PascalCase Type.token keys — see resolveColumnToken).
    const sameKey = (c: ColumnOptionParsed, key: string) =>
      c.token!.fullKey().toLowerCase() == key.toLowerCase();
    // "plain" = the column carries no customisation vs its default (no renamed label / summary / combine /
    // hidden) — so only its key/position distinguishes it from the default (Signum's `similar`, minus the
    // key check, which is done separately so it can be string-based).
    const isPlain = (c: ColumnOptionParsed) =>
      c.displayName == c.token!.niceName() && c.summaryToken == null && c.combineRows == null && !c.hiddenColumn;

    const toColumnOption = (c: ColumnOptionParsed) => ({
      token: c.token!.fullKey(),
      displayName: c.token!.niceName() == c.displayName ? undefined : c.displayName,
      summaryToken: c.summaryToken?.fullKey(),
      combineRows: c.combineRows,
      hiddenColumn: c.hiddenColumn,
    }) as ColumnOption;

    var ideal = getDefaultColumnKeys(queryToken);

    current = current.filter(a => a.token != null);

    if (ideal.every((key, i) => i < current.length && sameKey(current[i], key) && isPlain(current[i]))) {
      return {
        mode: "Add",
        columns: current.slice(ideal.length).map(c => toColumnOption(c))
      };
    }

    if (ideal.every((key, i) => i < current.length && sameKey(current[i], key))) {

      var replacements = current.filter((curr, i) => i < ideal.length && !isPlain(curr)).map(c => toColumnOption(c));
      var additions = current.slice(ideal.length).map(c => toColumnOption(c));

      return {
        mode: "ReplaceOrAdd",
        columns: [...replacements, ...additions]
      };
    }

    if (current.length < ideal.length) {
      const toRemove: ColumnOption[] = [];

      let j = 0;
      for (let i = 0; i < ideal.length; i++) {
        if (j < current.length && sameKey(current[j], ideal[i]) && isPlain(current[j]))
          j++;
        else
          toRemove.push({ token: ideal[i] });
      }

      if (toRemove.length + current.length == ideal.length && toRemove.length < current.length) {
        return {
          mode: "Remove",
          columns: toRemove
        };
      }
    }

    return {
      mode: "ReplaceAll",
      columns: current.map(c => toColumnOption(c)),
    };
  }

  function parseBoolean(value: any): boolean | undefined {
    if (value === "true" || value === true)
      return true;

    if (value === "false" || value === false)
      return false;

    return undefined;
  }

  export function parseFilterOptions(fos: (FilterOption | null | undefined)[], groupResults: boolean, queryToken: QueryToken): Promise<FilterOptionParsed[]> {

    const completer = new TokenCompleter(queryToken);
    var sto = SubTokensOptions.CanElement | SubTokensOptions.CanAnyAll | (groupResults ? SubTokensOptions.CanAggregate : 0);

    fos.notNull().forEach(fo => completer.requestFilter(fo));

    return completer.finished()
      .then(() => fos.notNull().map(fo => completer.toFilterOptionParsed(fo, sto)))
      .then(filters => parseFilterValues(filters).then(() => filters));
  }



  export function parseOrderOptions(orderOptions: (OrderOption | null | undefined)[], groupResults: boolean, queryToken: QueryToken): Promise<OrderOptionParsed[]> {

    const completer = new TokenCompleter(queryToken);
    var sto = SubTokensOptions.CanElement | SubTokensOptions.CanSnippet | (groupResults ? SubTokensOptions.CanAggregate : 0);
    orderOptions.notNull().forEach(a => completer.request(a.token.toString()));

    return completer.finished()
      .then(() => orderOptions.notNull().map(oo => ({
        token: completer.get(oo.token.toString(), sto),
        orderType: oo.orderType ?? "Ascending",
      }) as OrderOptionParsed));
  }

  export function parseColumnOptions(columnOptions: ColumnOption[], groupResults: boolean, queryToken: QueryToken): Promise<ColumnOptionParsed[]> {

    const completer = new TokenCompleter(queryToken);
    var sto = SubTokensOptions.CanElement | SubTokensOptions.CanToArray | SubTokensOptions.CanSnippet | (groupResults ? SubTokensOptions.CanAggregate : SubTokensOptions.CanOperation | SubTokensOptions.CanManual);
    columnOptions.forEach(a => completer.request(a.token.toString()));
    columnOptions.filter(a => a.summaryToken != null).forEach(a => completer.request(a.summaryToken!.toString()));

    return completer.finished()
      .then(() => columnOptions.map(co => {

        const token = completer.get(co.token.toString(), sto);

        return ({
          token: token,
          displayName: (typeof co.displayName == "function" ? co.displayName() : co.displayName) ?? token.niceName,
          summaryToken: co.summaryToken && completer.get(co.summaryToken.toString(), SubTokensOptions.CanAggregate),
          combineEquals: co.combineRows,
          hiddenColumn: co.hiddenColumn,
        }) as ColumnOptionParsed
      }));
  }



  export async function getPropsFromFilters(type: PseudoType, filterOptionsParsed: FilterOptionParsed[], options?: { avoidCustom?: boolean }): Promise<any> {

    if (!(options?.avoidCustom) && querySettings()[getTypeName(type)]?.customGetPropsFromFilter) {
      return querySettings()[getTypeName(type)].customGetPropsFromFilter!([...filterOptionsParsed]);
    }

    var result = getPropsFromFiltersSync(type, filterOptionsParsed, true);

    var promiseMembers = Object.entries(result).filter(([key, value]) => isPromise(value));

    await Promise.all(promiseMembers.map(async ([key, value]) => result[key] = await value));

    return result;
  }

  export function getPropsFromFiltersSync(type: PseudoType, filterOptionsParsed: FilterOptionParsed[], retrieveEntityInPromise: boolean = false): any {

    const ti = getTypeInfo(type);

    function getMemberForToken(ti: TypeInfo, fullKey: string) {
      var token = fullKey.tryAfter("Entity.") ?? fullKey;

      if (token.includes("."))
        return null;

      // A token key is PascalCase (`ShipName`), a reflected field camelCase (`shipName`) — and a token
      // written by hand before the keys were PascalCased is still the latter, so try it as given first.
      return ti.members[token] ?? ti.members[token.firstLower()];
    }

    const result: any = {};

    filterOptionsParsed.forEach(fo => {

      if (isFilterGroup(fo) ||
        fo.token == null ||
        !Options.tokenCanSetPropery(fo.token) ||
        fo.operation != "EqualTo" ||
        !isActive(fo))
        return;

      const mi = getMemberForToken(ti, fo.token!.fullKey());

      if (!mi)
        return;

      const valueOrPromise = tryConvert(fo.value, mi, retrieveEntityInPromise);

      result[mi.name.firstLower()] = valueOrPromise;
    });

    return result;
  }

  // ALTEA: the member's type is a FieldInfo (Signum's TypeReference is gone). Field flags read off
  // fieldInfo (lite / typeName), with altea's typeName vocab (String / Boolean / PlainDate / …).
  export function tryConvert(value: any, type: FieldInfo, retrieveEntityInPromise: boolean): any | undefined {

    if (value == null)
      return null;

    if (type.lite) {

      if (value instanceof Lite)
        return value;

      if (value instanceof Entity)
        return value.toLite();

      return undefined;
    }

    const ti = tryGetTypeInfo(type.typeName);

    if (ti?.kind == "Entity") {

      if (value instanceof Lite)
        return retrieveEntityInPromise ? Navigator.API.fetch(value) : value;

      if (value instanceof Entity)
        return value;

      return undefined;
    }

    if (type.typeName == "String" || type.typeName == "Guid" || type.typeName == "PlainDate" || getKindOfType(ti?.ctor) == "Enum") {
      if (typeof value === "string")
        return value;

      return undefined;
    }

    if (type.typeName == "Boolean") {
      if (typeof value === "boolean")
        return value;
    }

    if (isNumberType(type.typeName) || type.typeName == "Decimal") {
      if (typeof value === "number")
        return value;
    }

    return undefined;
  }


  export function getPropsFromFindOptions(type: PseudoType, fo: FindOptions | undefined): Promise<any> {
    if (fo == null)
      return Promise.resolve(undefined);

    return getQueryRoot(fo.queryName)
      .then(qt => parseFindOptions(fo, qt, true))
      .then(fop => getPropsFromFilters(type, fop.filterOptions));
  }

  export function toFindOptions(fo: FindOptionsParsed, queryToken: QueryToken, defaultIncludeDefaultFilters: boolean): FindOptions {

    const pair = smartColumns(fo.columnOptions, queryToken);

    const qs = getSettings(fo.queryKey);

    const defPagination = qs?.pagination ?? Options.defaultPagination;

    function equalsPagination(p1: Pagination, p2: Pagination) {
      return p1.mode == p2.mode && p1.elementsPerPage == p2.elementsPerPage && p1.currentPage == p2.currentPage;
    }

    var findOptions = {
      queryName: fo.queryKey,
      groupResults: fo.groupResults ? true : undefined,
      filterOptions: toFilterOptions(fo.filterOptions),
      orderOptions: fo.orderOptions.filter(a => !!a.token).map(o => ({ token: o.token.fullKey(), orderType: o.orderType }) as OrderOption),
      columnOptions: pair.columns,
      columnOptionsMode: pair.mode,
      pagination: fo.pagination && !equalsPagination(fo.pagination, defPagination) ? fo.pagination : undefined,
      systemTime: fo.systemTime,
    } as FindOptions;

    if (!findOptions.groupResults && findOptions.orderOptions) {
      var defaultOrder = getDefaultOrder(queryToken, qs);

      if (equalOrders(defaultOrder, findOptions.orderOptions.notNull()))
        findOptions.orderOptions = undefined;
    }

    var defaultFilters = getDefaultFilter(queryToken, qs);

    if (findOptions.filterOptions) {
      var filterOptions = findOptions.filterOptions.notNull();
      if (defaultFilters && defaultFilters.length <= filterOptions.length) {
        if (equalFilters(defaultFilters, filterOptions.slice(0, defaultFilters.length))) {
          findOptions.filterOptions = filterOptions.slice(defaultFilters.length);
          findOptions.includeDefaultFilters = true;
        }
      }
    }
    if (!findOptions.includeDefaultFilters)
      findOptions.includeDefaultFilters = false;

    // ALTEA divergence: `idf` only says something when the query HAS default filters. A query with a
    // simpleFilterBuilder (or one whose root isn't a full entity) has none — getDefaultFilter returns
    // undefined and parseFindOptions then prepends nothing for EITHER value — so round-tripping the flag
    // just noises up the URL (`/find/Order?idf=false`). Signum always emits it when it differs from the
    // page default.
    if (defaultFilters == null || defaultFilters.length == 0 || findOptions.includeDefaultFilters == defaultIncludeDefaultFilters)
      delete findOptions.includeDefaultFilters;

    return findOptions;
  }

  // Token equality for the default-order / default-filter round-trip, compared CASE-INSENSITIVELY: one
  // side is a DECLARED token (a `Type.token(a => a.productName)` string, see tokenSequence), the other the
  // PARSED token's fullKey. The two agree now — both PascalCase — but a declaration written before they
  // did does not, and a case-sensitive `==` would then let every default filter / order leak back into the
  // URL instead of being recognised and dropped. Same tolerance resolveColumnToken / smartColumns keep.
  function equalTokens(a: string | QueryTokenString<any> | undefined, b: string | QueryTokenString<any> | undefined): boolean {
    return (a == undefined ? undefined : a.toString().toLowerCase()) == (b == undefined ? undefined : b.toString().toLowerCase());
  }

  function equalOrders(as: OrderOption[] | undefined, bs: OrderOption[] | undefined): boolean {
    if (as == undefined && bs == undefined)
      return true;

    if (as == undefined || bs == undefined)
      return false;

    return as.length == bs.length && as.every((a, i) => {
      var b = bs![i];

      return equalTokens(a.token, b.token) &&
        a.orderType == b.orderType;
    });
  }

  function equalFilters(as: FilterOption[] | undefined, bs: FilterOption[] | undefined): boolean {

    if (as == undefined && bs == undefined)
      return true;

    if (as == undefined || bs == undefined)
      return false;

    return as.length == bs.length && as.every((a, i) => {
      var b = bs![i];

      return equalTokens(a.token, b.token) &&
        (a as FilterGroupOption).groupOperation == (b as FilterGroupOption).groupOperation &&
        ((a as FilterConditionOption).operation ?? "EqualTo") == ((b as FilterConditionOption).operation ?? "EqualTo") &&
        (a.value == b.value || ((a.value instanceof Lite || a.value instanceof Entity) && a.value.is(b.value))) && // altea: .is() is an instance method (Signum's free is())
        Dic.equals(a.pinned, b.pinned, true) &&
        equalFilters((a as FilterGroupOption).filters?.notNull(), (b as FilterGroupOption).filters?.notNull());
    });
  }

  export const defaultOrderColumn: string = "Id";

  export function getDefaultOrder(queryToken: QueryToken, qs: QuerySettings | undefined): OrderOption[] | undefined {
    if (qs?.defaultOrders)
      return qs.defaultOrders;

    // ALTEA: the query's entity type comes from its queryKey (Signum read it off the "Entity" column's
    // TypeReference; altea columns carry a RuntimeType, and the root isn't a column entry).
    const ti = tryGetTypeInfo(getKey(queryToken.queryName));

    // Case-insensitive: the id token's fullKey is "id" (the field name) while defaultOrderColumn is "Id",
    // so an exact `==` never matches and default ordering silently no-ops. The order token itself resolves
    // fine downstream (the completer is case-insensitive), but we must return its ACTUAL fullKey here so the
    // trivial-order round-trip in toFindOptions (equalOrders, case-sensitive) recognises it and drops it from
    // the URL — otherwise the default order leaks out as `order0=-id`.
    const idToken = queryToken.subTokens(SubTokensOptionsAll).find(t => t.fullKey().toLowerCase() == defaultOrderColumn.toLowerCase());
    if (!idToken)
      return undefined;

    return [{
      token: idToken.fullKey(),
      orderType: (ti == null || ti.entityData == "Transactional") ? "Descending" : "Ascending"
    }];
  }

  export function getDefaultFilter(queryToken: QueryToken | undefined, qs: QuerySettings | undefined): FilterOption[] | undefined {
    if (qs?.defaultFilters)
      return qs.defaultFilters;

    if (qs?.simpleFilterBuilder)
      return undefined;

    // Signum gated this on `qd.columns["Entity"]` (a real entity query, not a custom projection). altea's
    // equivalent: the query root is a full entity (has implementations) — a ModelEntity projection row has
    // no whole-entity ToString/Id to search on. Tokens are rootless (root key is "", so "ToString"/"Id",
    // NOT Signum's "Entity.ToString"/"Entity.Id" — those don't resolve and reject parseFindOptions).
    if (queryToken == null || queryToken.getImplementations() != undefined)
      return [filterGroupSearch()];
    else
      return undefined;
  }

  export function isAggregate(fop: FilterOptionParsed): boolean {
    if (isFilterGroup(fop))
      return fop.filters.some(f => isAggregate(f));

    return fop.token != null && fop.token.hasAggregate();
  }

  export function toFilterOptions(filterOptionsParsed: FilterOptionParsed[]): FilterOption[] {

    function toFilterOption(fop: FilterOptionParsed): FilterOption | null {

      var pinned = fop.pinned && Dic.simplify({ ...fop.pinned }) as PinnedFilter;
      if (isFilterGroup(fop))
        return ({
          token: fop.token && fop.token.fullKey(),
          groupOperation: fop.groupOperation,
          value: fop.value === "" ? undefined : fop.value,
          pinned: pinned,
          dashboardBehaviour: fop.dashboardBehaviour,
          filters: fop.filters.map(fp => toFilterOption(fp)).filter(fo => !!fo),
        }) as FilterGroupOption;
      else {
        if (fop.token == null)
          return null;

        return ({
          token: fop.token && fop.token.fullKey(),
          operation: fop.operation,
          value: fop.value === "" ? undefined : fop.value,
          frozen: fop.frozen ? true : undefined,
          pinned: pinned,
          dashboardBehaviour: fop.dashboardBehaviour,
        }) as FilterConditionOption;
      }
    }

    return filterOptionsParsed.map(fop => toFilterOption(fop)).filter(fo => fo != null) as FilterOption[];
  }

  export function parseFindOptions(findOptions: FindOptions, queryToken: QueryToken, defaultIncludeDefaultFilters: boolean): Promise<FindOptionsParsed> {
    const fo = autoRemoveTrivialColumns(findOptions);

    fo.columnOptions = mergeColumns(queryToken, fo.columnOptionsMode ?? "Add", fo.columnOptions?.notNull().map(toColumnOption) ?? []);

    var qs: QuerySettings | undefined = querySettings()[getKey(queryToken.queryName)];

    if (!fo.groupResults && (!fo.orderOptions || fo.orderOptions.length == 0)) {
      var defaultOrder = getDefaultOrder(queryToken, qs);

      if (defaultOrder)
        fo.orderOptions = defaultOrder;
    }

    if (fo.includeDefaultFilters == null ? defaultIncludeDefaultFilters : fo.includeDefaultFilters) {
      var defaultFilters = getDefaultFilter(queryToken, qs);
      if (defaultFilters)
        fo.filterOptions = [...defaultFilters, ...fo.filterOptions ?? []];
    }

    if (fo.filterOptions)
      fo.filterOptions = simplifyPinnedFilters(fo.filterOptions.notNull());

    const canAggregate = (findOptions.groupResults ? SubTokensOptions.CanAggregate : 0);
    const canAggregateXorOperation = (canAggregate != 0 ? canAggregate : SubTokensOptions.CanOperation | SubTokensOptions.CanManual);
    const canTimeSeries = (fo.systemTime?.mode == QueryTokenString.timeSeries.token ? SubTokensOptions.CanTimeSeries : 0);

    const completer = new TokenCompleter(queryToken);


    if (fo.filterOptions)
      fo.filterOptions.notNull().forEach(fo => completer.requestFilter(fo));

    if (fo.orderOptions)
      fo.orderOptions.notNull().forEach(oo => completer.request(oo.token.toString()));

    if (fo.columnOptions) {
      fo.columnOptions.notNull().map(toColumnOption).forEach(co => completer.request(co.token.toString()));
      fo.columnOptions.notNull().map(toColumnOption).filter(a => a.summaryToken).forEach(co => completer.request(co.summaryToken!.toString()));
    }

    return completer.finished().then(() => {

      var result: FindOptionsParsed = {
        queryKey: getKey(queryToken.queryName),
        groupResults: fo.groupResults == true,
        pagination: fixPagination(fo.pagination != null ? fo.pagination : qs?.pagination ?? Options.defaultPagination),
        systemTime: fo.systemTime && fixSystemTime(fo.systemTime),

        columnOptions: (fo.columnOptions?.notNull().map(toColumnOption) ?? []).map(co => {

          const token = completer.get(co.token.toString(), SubTokensOptions.CanElement | SubTokensOptions.CanToArray | SubTokensOptions.CanSnippet | canAggregateXorOperation | canTimeSeries);

          return softCast<ColumnOptionParsed>({
            token: token,
            displayName: (typeof co.displayName == "function" ? co.displayName() : co.displayName) ?? token.niceName(),
            summaryToken: co.summaryToken ? completer.get(co.summaryToken.toString(), SubTokensOptions.CanElement | SubTokensOptions.CanAggregate) : undefined,
            hiddenColumn: co.hiddenColumn,
            combineRows: co.combineRows,
          });
        }),

        orderOptions: (fo.orderOptions?.notNull() ?? []).map(oo => ({
          token: completer.get(oo.token.toString(), SubTokensOptions.CanElement | SubTokensOptions.CanSnippet | canAggregate | canTimeSeries),
          orderType: oo.orderType,
        }) as OrderOptionParsed),

        filterOptions: (fo.filterOptions?.notNull() ?? []).map(fo => completer.toFilterOptionParsed(fo, SubTokensOptions.CanElement | SubTokensOptions.CanAnyAll | canAggregate | canTimeSeries)),
      };

      return parseFilterValues(result.filterOptions)
        .then(() => result)
    });
  }

  function fixPagination(p: Pagination): Pagination {
    return {
      mode: p.mode,
      elementsPerPage: p.mode == "All" ? undefined : p.elementsPerPage == null || p.elementsPerPage < 0 ? 20 : p.elementsPerPage,
      currentPage: p.mode != "Paginate" ? undefined : p.currentPage == null || p.currentPage < 0 ? 1 : p.currentPage,
    };
  }

  function fixSystemTime(p: SystemTime): SystemTime {
    return {
      ...p
    };
  }

  function simplifyPinnedFilters(fos: FilterOption[]): FilterOption[] {

    const toRemove: FilterOption[] = [];
    const result = fos.map(fo => {
      if (fo.pinned != null &&
        (fo.pinned?.active == "Always" || fo.pinned?.active == "WhenHasValue") &&
        !isFilterGroup(fo)) {

        var fo2 = fos.firstOrNull(fo2 =>
          fo2.pinned == null &&
          !isFilterGroup(fo2) &&
          // TODO(port): `similarToken` (Signum's `client/Search`, not ported) — token-string equality until
          // then, which misses two tokens that differ only by an `Entity.` root.
          fo.token?.toString() == fo2.token?.toString() &&
          (fo.operation ?? "EqualTo") == (fo2.operation ?? "EqualTo") &&
          (fo.pinned?.active == "Always" || fo2.value != null));

        if (fo2 != null) {
          toRemove.push(fo2);
          return { ...fo, value: fo2.value } as FilterConditionOption;
        }
      }
      return fo;

    });

    return result.filter(fo => fo && !toRemove.includes(fo));
  }

  export function getQueryRequest(fo: FindOptionsParsed, qs?: QuerySettings, avoidHiddenColumns?: boolean): QueryRequest {

    return {
      queryKey: fo.queryKey,
      groupResults: fo.groupResults,
      filters: toFilterRequests(fo.filterOptions),
      columns: fo.columnOptions.filter(a => a.token != undefined).map(co => ({ token: co.token!.fullKey(), displayName: co.displayName! }))
        .concat((!fo.groupResults && !avoidHiddenColumns && qs?.hiddenColumns || []).map(co => ({ token: co.token.toString(), displayName: "" }))),
      orders: fo.orderOptions.filter(a => a.token != undefined).map(oo => ({ token: oo.token.fullKey(), orderType: oo.orderType })),
      pagination: fo.pagination,
      systemTime: fo.systemTime,
    };
  }

  export function getSummaryQueryRequest(fo: FindOptionsParsed): QueryRequest | null {

    var summaryTokens = fo.columnOptions.filter(a => a.summaryToken != undefined).map(a => a.summaryToken!)
      .filter(a => a.hasAggregate());

    if (summaryTokens.length == 0)
      return null;

    return {
      queryKey: fo.queryKey,
      groupResults: true,
      filters: toFilterRequests(fo.filterOptions),
      columns: summaryTokens.map(sqt => ({ token: sqt.fullKey(), displayName: sqt.niceName() })),
      orders: [],
      pagination: { mode: "All" }, //Should be 1 result anyway
      systemTime: fo.systemTime,
    };
  }

  export function validateNewEntities(fo: FindOptions): string | undefined {

    function getValues(fo: FilterOption): any[] {
      if (isFilterGroup(fo))
        return fo.filters.notNull().flatMap(f => getValues(f));

      return [fo.value];
    }

    var allValues = (fo.filterOptions?.notNull() ?? []).flatMap(fo => getValues(fo));

    var allNewTypes = allValues.flatMap(a => getTypeIfNew(a));

    if (allNewTypes.length == 0)
      return undefined;

    return `Filtering by new ${allNewTypes.joinComma(" and ")}. Consider hiding the control for new entities.`;
  }

  function getTypeIfNew(val: any): string[] {
    if (!val)
      return [];

    if (val instanceof Entity && val.isNew)
      return [getTypeName(val)];

    if (val instanceof Lite && val.id == null)
      return [getTypeName(val)];

    if (Array.isArray(val))
      return val.flatMap(v => getTypeIfNew(v));

    return [];
  }



  export function exploreOrView(findOptions: FindOptions): Promise<void> {
    return fetchLites({ queryName: findOptions.queryName, filterOptions: findOptions.filterOptions ?? [], orderOptions: [], count: 2 }).then(list => {
      if (list.length == 1)
        return Navigator.view(list[0], { buttons: "close" }).then(() => undefined);
      else
        return explore(findOptions);
    });
  }

  export function useQueryValue<T = number>(queryName: PseudoType | null, filterOptions: (FilterOption | null | undefined)[], valueToken?: QueryTokenString<T> | string, multipleValues?: boolean, extraDeps?: React.DependencyList): T | null | undefined {

    var query = {};
    Encoder.encodeFilters(filterOptions);

    return useAPI(() => !queryName ? null : getQueryValue(queryName, filterOptions, valueToken, multipleValues),
      [
        queryName && getQueryKey(queryName),
        QueryString.stringify(query),
        valueToken?.toString(),
        multipleValues,
        ...(extraDeps ?? [])
      ]);
  }

  export function getQueryValue<T = number>(queryName: PseudoType, filterOptions: (FilterOption | null | undefined)[], valueToken?: QueryTokenString<T> | string, multipleValues?: boolean): Promise<T> {
    return getQueryRoot(queryName).then(qt => {
      return parseFilterOptions(filterOptions ?? [], false, qt).then(fops => {

        let filters = toFilterRequests(fops);

        return API.queryValue({ queryKey: getKey(qt.queryName), filters, valueToken: valueToken?.toString(), multipleValues });
      });
    });
  }

  export function toFilterRequests(fops: FilterOptionParsed[], overridenValue?: OverridenValue): FilterRequest[] {
    return fops.map(fop => toFilterRequest(fop, overridenValue)).filter(a => a != null) as FilterRequest[];
  }

  interface OverridenValue {
    value: any;
    convertListToScalar?: boolean;
  }


  export function toFilterRequest(fop: FilterOptionParsed, overridenValue?: OverridenValue): FilterRequest | undefined {

    if (fop.pinned && (fop.pinned.active == "Checkbox_Unchecked" || fop.pinned.active == "NotCheckbox_Checked"))
      return undefined;

    if (fop.dashboardBehaviour == "UseAsInitialSelection")
      return undefined;

    const operation = (fop as FilterConditionOptionParsed).operation;

    if (fop.pinned && overridenValue == null) {
      if (fop.pinned.splitValue) {

        if (!fop.value || Array.isArray(fop.value) && fop.value.length == 0)
          return undefined;

        if (!canSplitValue(fop))
          throw new Error("Split text only works with string");


        if (typeof fop.value == "string") {
          const parts = fop.value.split(/\s+/);

          return ({
            groupOperation: "And",
            token: fop.token?.fullKey(),
            filters: parts.filter(a => a.length > 0).map(part => toFilterRequest(fop, { value: part })),
          }) as FilterGroupRequest;
        }
        if (operation && isList(operation)) {

          const parts = (fop.value as unknown[]);

          var newOperation: FilterOperationKeys = operation == "IsIn" ? "EqualTo" : "DistinctTo";

          return ({
            groupOperation: "And",
            //token: fop.token?.fullKey(),
            filters: parts.map(part => toFilterRequest({ ...fop, operation: newOperation }, { value: part })),
          }) as FilterGroupRequest;
        }

        if (isFilterGroup(fop) && Array.isArray(fop.value)) {
          const parts = fop.value as any[];
          return ({
            groupOperation: "And",
            filters: parts.map(part => toFilterRequest(fop, { value: part, convertListToScalar: true })).filter(a => a != null)
          }) as FilterGroupRequest;
        }
      }
      else if (isFilterGroup(fop)) {

        if (fop.pinned.active == "WhenHasValue" && (fop.value == null || fop.value == "" || Array.isArray(fop.value) && fop.value.length == 0)) {
          return undefined;
        }

        if (fop.pinned.active == "Checkbox_Checked") {

        } else {
          return toFilterRequest(fop, { value: fop.value });
        }

      }
    }

    if (isFilterGroup(fop)) {
      const filters = toFilterRequests(fop.filters, overridenValue);

      // Every child is inactive (e.g. unchecked or empty pinned filters): the group imposes no condition.
      // Sent empty, an "Or" group would evaluate to false and hide every row.
      if (filters.length == 0)
        return undefined;

      return ({
        groupOperation: fop.groupOperation,
        token: fop.token && fop.token.fullKey(),
        filters: filters
      } as FilterGroupRequest);
    }
    else {
      if (fop.token == null || fop.token.filterType == null || fop.operation == null)
        return undefined;

      // A list operation (IsIn / IsNotIn) with nothing picked holds [] rather than null. Sent as "IsIn []" it
      // matches no row, and inside an "Or" group with every other child inactive it hides everything.
      if (overridenValue == null && fop.pinned && fop.pinned.active == "WhenHasValue" &&
        (fop.value == null || fop.value === "" || Array.isArray(fop.value) && fop.value.length == 0))
        return undefined;

      const effectiveOp: FilterOperationKeys = overridenValue?.convertListToScalar && isList(fop.operation)
        ? (fop.operation == "IsIn" ? "EqualTo" : "DistinctTo")
        : fop.operation;

      const value = overridenValue ? overridenValue.value : fop.value;

      if (fop.token && typeof value == "string") {
        // ALTEA: a token's value type is a FilterType (Signum tested type.name against C# type names).
        if (fop.token.filterType == "Integer" || fop.token.filterType == "Decimal") {

          const numVal = parseInt(value);

          // TODO(port): the per-type min/max overflow guard. The reason recorded here — "altea has a single
          // numeric type" — is wrong: the int/long/decimal split lives in `subTypeName`, and `numberLimits`
          // in `./numberFormat` is exactly that map, beside the `toNumberFormat` this file already takes
          // from it. Only the check is missing; a NaN
          // still removes the value.
          if (isNaN(numVal)) {
            if (overridenValue)
              return undefined;

            return ({
              token: fop.token.fullKey(),
              operation: effectiveOp,
              value: undefined,
            } as FilterConditionRequest);
          }

          return ({
            token: fop.token.fullKey(),
            operation: effectiveOp,
            value: numVal,
          } as FilterConditionRequest);
        }

        if (fop.token.filterType == "Guid") {
          if (!isValidGuid(value)) {
            if (overridenValue)
              return undefined;

            return ({
              token: fop.token.fullKey(),
              operation: effectiveOp,
              value: undefined,
            } as FilterConditionRequest);
          }

          return ({
            token: fop.token.fullKey(),
            operation: effectiveOp,
            value: value,
          } as FilterConditionRequest);
        }
      }

      if (Array.isArray(value)) {
        return ({
          token: fop.token.fullKey(),
          operation: effectiveOp,
          value: isList(fop.operation) ? value.notNull() : value,
        } as FilterConditionRequest);
      }

      return ({
        token: fop.token.fullKey(),
        operation: effectiveOp,
        value: value,
      } as FilterConditionRequest);
    }
  }


  function isValidGuid(str: string) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);
  }

  export async function fetchLites<T extends Entity>(fo: FetchOptions<T>): Promise<Lite<T>[]> {

    var qt = await getQueryRoot(fo.queryName!);
    var filters = await parseFilterOptions(fo.filterOptions ?? [], false, qt);
    var orders = await parseOrderOptions(fo.orderOptions ?? [], false, qt);

    var result = await API.fetchLites({

      queryKey: getKey(qt.queryName),

      filters: toFilterRequests(filters),

      orders: orders.map(oo => ({
        token: oo.token!.fullKey(),
        orderType: oo.orderType
      }) as OrderRequest),

      count: fo.count ?? null
    });

    return result as Lite<T>[];
  }

  export async function fetchEntities<T extends Entity>(fo: FetchOptions<T>): Promise<T[]> {
    const qt = await getQueryRoot(fo.queryName!);
    const filters = await parseFilterOptions(fo.filterOptions ?? [], false, qt);
    const orders = await parseOrderOptions(fo.orderOptions ?? [], false, qt);

    const entities = await API.fetchEntities({

      queryKey: getKey(qt.queryName),

      filters: toFilterRequests(filters),

      orders: orders.map(oo => ({
        token: oo.token!.fullKey(),
        orderType: oo.orderType
      }) as OrderRequest),

      count: fo.count ?? null,
    });

    return entities as T[];
  }

  export function defaultNoColumnsAllRows(fo: FindOptions, count: number | undefined): FindOptions {

    const newFO = { ...fo };

    if (newFO.columnOptions == undefined && newFO.columnOptionsMode == undefined) {

      newFO.columnOptions = [];
      newFO.columnOptionsMode = "ReplaceAll";
    }

    if (newFO.pagination == undefined) {
      newFO.pagination = count == undefined ? { mode: "All" } : { mode: "Firsts", elementsPerPage: count };
    }


    return newFO;
  }

  export function autoRemoveTrivialColumns(fo: FindOptions): FindOptions {

    var newFO = { ...fo };

    if (newFO.columnOptions == undefined && newFO.columnOptionsMode == undefined && newFO.filterOptions) {
      var trivialColumns = getTrivialColumns(newFO.filterOptions.notNull());

      if (trivialColumns.length) {
        newFO.columnOptions = trivialColumns;
        newFO.columnOptionsMode = "Remove";
      }
    }

    return newFO;
  }

  export function getTrivialColumns(fos: FilterOption[]): ColumnOption[] {
    return fos
      .filter(fo => !isFilterGroup(fo) && (fo.operation == null || fo.operation == "EqualTo") && !fo.token.toString().includes(".") && fo.pinned == null && fo.value != null)
      .map(fo => ({ token: fo.token }) as ColumnOption);
  }
  export async function parseSingleToken(queryName: PseudoType, token: string | QueryTokenString<any>, subTokenOptions: SubTokensOptions): Promise<QueryToken> {

    var qt = await getQueryRoot(getQueryKey(queryName));
    const completer = new TokenCompleter(qt);
    const result = completer.request(token.toString());
    await completer.finished();
    return completer.get(token.toString(), subTokenOptions);
  }

  export async function parseTokens(queryName: PseudoType, tokens: (string | QueryTokenString<any>)[], subTokenOptions: SubTokensOptions): Promise<QueryToken[]> {
    var qt = await getQueryRoot(getQueryKey(queryName));
    const completer = new TokenCompleter(qt);
    tokens.forEach(token => completer.request(token.toString()));
    await completer.finished();
    return tokens.map(token => completer.get(token.toString(), subTokenOptions));
  }

  // ALTEA REWRITE of Signum's TokenCompleter. Signum resolved token STRINGS to QueryToken instances by
  // fetching them from the server (/api/query/parseTokens + subTokens) and rebuilding a flat-DTO tree.
  // altea generates tokens CLIENT-SIDE: it walks each fullKey hop-by-hop from the entity root using the
  // shared `generateSubTokens` (entities getSubTokens: local metadata ∪ server-only tokens fetched via
  // TokenCache), caching by fullKey. The public surface (requestFilter/request/finished/get/
  // getSubTokens/toFilterOptionParsed) is unchanged so the parse functions are untouched.
  export class TokenCompleter {

    private cache = new Map<string, QueryToken>();
    private requested = new Set<string>();
    private readonly root: QueryToken;

    constructor(public queryToken: QueryToken) {
      this.root = queryToken;
      queryToken.subTokens(SubTokensOptionsAll).forEach(t => this.cache.set(t.fullKey().toLowerCase(), t));
    }

    requestFilter(fo: FilterOption): void {
      if (isFilterGroup(fo)) {
        fo.token && this.request(fo.token.toString());
        fo.filters.notNull().forEach(f => this.requestFilter(f));
      } else {
        this.request(fo.token.toString());
      }
    }

    // A stored token as this completer addresses it: LEGACY MODE drops the leading `Entity.` a Signum
    // database's token carries (see stripLegacyRootPrefix — one direction, reading only).
    private normalize(fullKey: string): string {
      return stripLegacyRootPrefix(this.root, fullKey, SubTokensOptionsAll);
    }

    request(fullKey: string): void {
      // Token keys are matched case-insensitively, so a token stored under an older spelling
      // (altea's own field keys were camelCase before they were PascalCased like Signum's) still
      // resolves. The cache is keyed by lowercased fullKey; the server's own lookup now agrees.
      const key = this.normalize(fullKey);
      if (key != "" && !this.cache.has(key.toLowerCase()))
        this.requested.add(key);
    }

    finished(): Promise<void> {
      return this.resolveAll(Array.from(this.requested)).then(() => { this.requested.clear(); });
    }

    private async resolveAll(fullKeys: string[]): Promise<void> {
      for (const fullKey of fullKeys)
        await this.resolveToken(fullKey);
    }

    // Walk a fullKey hop-by-hop from the entity root, generating each level's sub-tokens client-side
    // and caching them; returns the resolved token (or undefined if the path is invalid).
    private async resolveToken(rawKey: string): Promise<QueryToken | undefined> {
      const fullKey = this.normalize(rawKey);
      if (fullKey == "")
        return this.root;
      const existing = this.cache.get(fullKey.toLowerCase());
      if (existing != null)
        return existing;

      const parentKey = parentTokenKey(fullKey);
      const parent = parentKey == null ? this.root : await this.resolveToken(parentKey);
      if (parent == null)
        return undefined;

      const subs = await generateSubTokens(parent, SubTokensOptionsAll);
      subs.forEach(t => this.cache.set(t.fullKey().toLowerCase(), t));
      // Matched by the LAST key among the parent's sub-tokens, not by fullKey: under a legacy hop (below) the
      // parent's real fullKey carries the `@valueField` the stored key leaves out, so its sub-tokens are cached
      // as `X.Any.Element.Date.Year` while the stored key asks for `X.Any.Date.Year`.
      const lastKey = splitTokenKey(fullKey).at(-1)!.toLowerCase();
      const found = this.cache.get(fullKey.toLowerCase()) ?? subs.find(t => t.key.toLowerCase() == lastKey);
      if (found != null) {
        this.cache.set(fullKey.toLowerCase(), found);
        return found;
      }

      // LEGACY MODE: Signum navigates on from a `@valueField` row's element without naming the field
      // (`X.SeparatedByComma.Begriff` is altea's `X.SeparatedByComma.TargetObjectCategory.Begriff`) — the
      // mid-path hop `legacySubToken` makes on the server. Cached under the stored key as well, so `get`
      // and deeper keys built on it find it.
      const vf = usingLegacyPropertyPaths() ? valueFieldSubToken(parent, SubTokensOptionsAll) : undefined;
      if (vf == null)
        return undefined;
      const vfSubs = await generateSubTokens(vf, SubTokensOptionsAll);
      vfSubs.forEach(t => this.cache.set(t.fullKey().toLowerCase(), t));
      const hopped = vfSubs.find(t => t.key.toLowerCase() == lastKey);
      if (hopped != null)
        this.cache.set(fullKey.toLowerCase(), hopped);
      return hopped;
    }

    get(rawKey: string, options: SubTokensOptions): QueryToken {
      const fullKey = this.normalize(rawKey);
      // The ROOT entity token is addressed by the empty key and is never in the sub-token cache — the same
      // shortcut `resolveToken` takes. Without it a filter or column on the entity itself
      // (`{ token: "", operation: "DistinctTo", value: someLite }` — altea-tree's MoveTreeModel picker)
      // resolves fine and then throws here.
      const found = fullKey == "" ? this.root : this.cache.get(fullKey.toLowerCase());
      if (!found)
        throw new Error(`Token with key '${fullKey}' not found on query '${getKey(this.queryToken.queryName)}'`);

      // LEGACY MODE: a Signum MList element IS the value, so a stored `Telephones.Any` means altea's
      // `Telephones.Any.Telephone` — the hop through the row's `@valueField`, the same one the server's
      // `QueryLogic.getToken` makes. Reading only, as `stripLegacyRootPrefix` is.
      const token = appendLegacyValueField(found, SubTokensOptionsAll);
      if (token !== found)
        this.cache.set(token.fullKey().toLowerCase(), token);

      const invalid = tokenNotAllowedReason(token, options);
      if (invalid != null)
        throw new Error(`Token with key '${fullKey}' on query '${getKey(this.queryToken.queryName)}' not valid (${invalid} not allowed)`);
      return token;
    }

    async getSubTokens(parentToken: QueryToken | undefined, options: SubTokensOptions, autoExpand: boolean): Promise<QueryToken[]> {
      // Both branches must go through `generateSubTokens` (entities `getSubTokens`): it is what merges the
      // SERVER-ONLY tokens — every registered expression — into the locally generated metadata ones. The
      // root branch used to call the purely local `subTokens`, so an expression registered on the query's
      // OWN type was invisible in every token picker while the same expression on a nested token showed
      // fine: `Details.Element.SubTotalPrice` was offered, `TotalPrice` was not, and neither were the
      // TimeMachine (`SystemValidFrom`), alert, case or altea-tree (`Children` / `Descendants`) tokens.
      const candidates = parentToken == null
        ? await generateSubTokens(this.queryToken, SubTokensOptionsAll)
        : await generateSubTokens(parentToken, options);
      candidates.forEach(t => this.cache.set(t.fullKey().toLowerCase(), t));

      let flat = candidates;
      if (autoExpand) {
        // Signum's autoExpandToken: recursively pull an autoExpand token's OWN sub-tokens inline, so an
        // embedded / collection / polymorphic reference (and altea's @part collections) reach their
        // members without extra clicks. Direct children are ordered before the flattened descendants.
        // Siblings expand CONCURRENTLY (Promise.all, then flatten — which keeps the candidate order the
        // sequential loop gave). Each one can still cost a round trip for its server-only tokens, and a
        // level of ten of those awaited one after another is ten latencies for work that has no order
        // between its parts. Signum pays none of them: its subTokens response nests an autoExpand child's
        // own sub-tokens, so its walk is synchronous over the cache.
        const expand = async (t: QueryToken): Promise<QueryToken[]> => {
          if (!t.autoExpand)
            return [t];
          const subs = await generateSubTokens(t, options);
          subs.forEach(s => this.cache.set(s.fullKey().toLowerCase(), s));
          return [t, ...(await Promise.all(subs.map(expand))).flatMap(a => a)];
        };
        const expanded = (await Promise.all(candidates.map(expand))).flatMap(a => a);
        flat = expanded.orderBy(a => a.parent == parentToken ? 0 : 1);
      }

      return flat.filter(t => {
        // hideInAutoExpand tokens (Count / HasValue / Any-All / ToArray / Element2-3 / …) are omitted from
        // the flattened list UNLESS the user drilled directly into their parent. Harmless when not
        // flattening: a direct child's parent IS parentToken, so the guard never fires.
        if (t.hideInAutoExpand && t.parent?.fullKey() != parentToken?.fullKey())
          return false;
        return tokenNotAllowedReason(t, options) == null;
      });
    }

    toFilterOptionParsed(fo: FilterOption, options: SubTokensOptions): FilterOptionParsed {
      if (isFilterGroup(fo)) {
        const token = fo.token ? this.get(fo.token.toString(), options) : undefined;
        return ({
          token,
          groupOperation: fo.groupOperation,
          value: fo.value,
          pinned: fo.pinned && toPinnedFilterParsed(fo.pinned),
          dashboardBehaviour: fo.dashboardBehaviour,
          filters: fo.filters.notNull().map(f => this.toFilterOptionParsed(f, options)),
          frozen: fo.frozen || false,
        } as FilterGroupOptionParsed);
      } else {
        const token = this.get(fo.token.toString(), options);
        return ({
          token,
          operation: fo.operation ?? getFilterOperations(token).orderBy(a => a == "EqualTo" ? 0 : 1).firstOrNull() ?? "EqualTo",
          value: fo.value,
          frozen: fo.frozen || false,
          removeElementWarning: fo.removeElementWarning,
          pinned: fo.pinned && toPinnedFilterParsed(fo.pinned),
          dashboardBehaviour: fo.dashboardBehaviour,
        } as FilterConditionOptionParsed);
      }
    }
  }

  // The entity-root token of a query (altea builds it locally from the query's entity type).
  function clientRootToken(queryKey: string): QueryToken {
    const ti = getTypeInfo(queryKey);
    // TypeInfo.ctor is declared `Function` across reflection; a registered type's is always an
    // entity/embedded/model constructor, which is what RootToken (and QueryName) now ask for.
    return new RootToken(ti.ctor as Type<BaseEntity>);
  }

  // Which sub-token family (if any) is disallowed by `options` — the reason, or null when allowed.
  function tokenNotAllowedReason(t: QueryToken, options: SubTokensOptions): string | null {
    if ((options & SubTokensOptions.CanAggregate) == 0 && t.hasAggregate()) return "aggregates";
    if ((options & SubTokensOptions.CanAnyAll) == 0 && t.hasAnyOrAll()) return "Any/All";
    if ((options & SubTokensOptions.CanElement) == 0 && t.hasElement()) return "Element";
    if ((options & SubTokensOptions.CanOperation) == 0 && t.hasOperation()) return "Operation";
    if ((options & SubTokensOptions.CanToArray) == 0 && t.hasToArray()) return "ToArray";
    if ((options & SubTokensOptions.CanSnippet) == 0 && t.hasSnippet()) return "Snippet";
    if ((options & SubTokensOptions.CanManual) == 0 && t.hasManual()) return "Manual";
    if ((options & SubTokensOptions.CanNested) == 0 && t.hasNested()) return "Nested";
    if ((options & SubTokensOptions.CanTimeSeries) == 0 && t.hasTimeSeries()) return "TimeSeries";
    return null;
  }

  // Signum's `parseFilterValues` — coerce each filter's value to what its TOKEN wants. Everything that
  // reaches a FilterOption from OUTSIDE the FilterBuilder arrives as a STRING: the url
  // (`filter0=Target~EqualTo~UserQuery;37ae5c35-…`, decoded by Decoder.decodeFilters), a hand-written
  // FindOptions, a stored asset. Without this the string travels to the server AS the filter constant,
  // and a "Lite" token then has a string where the engine wants a Lite — the whole key lands in an
  // integer id column ("invalid input syntax for type integer: \"User;1\"") or, on an @implementedByAll
  // token whose row filter reads the constant back (altea-diff-log's FilteringByTarget), the audit
  // dereferences `lite.entityType` and dies on undefined. It also fixes the UI: the filter row binds an
  // EntityLine, which needs a Lite, not its key.
  //
  // Then the lites are NAMED. A lite parsed from a key carries an id and a type and nothing else, so
  // `filter0=Customer~EqualTo~Person;01a0b933-…` rendered as LiteImp's fallback "Person 01a0b933-…" in
  // the filter's EntityLine until something asked the server who that is. This is Signum's
  // `Navigator.API.fillLiteModelsArray` branch, over altea's toStr rather than a lite MODEL (altea has
  // none — a custom lite carries its fields itself and still displays through toStr). It is the whole
  // reason this function is async, and it is why it runs BEFORE the SearchControl first renders.
  //
  // One Signum branch still has no counterpart: DateTime normalization — an altea date filter value IS an ISO string on both sides (the FilterBuilder
  // trims it to the token's precision when the token changes) and the server coerces it with
  // `Temporal.PlainDate(Time).from`, which accepts either precision — where Signum has to convert
  // between DateOnly and DateTime itself.
  export function parseFilterValues(filterOptions: FilterOptionParsed[]): Promise<void> {

    function parseFilterValue(fo: FilterOptionParsed): void {
      if (isFilterGroup(fo)) {
        fo.filters.forEach(f => parseFilterValue(f));

        // A group holding IsIn conditions carries the LIST itself (the "search in several columns"
        // shape); its elements are typed by the first condition's token.
        if (isGroupList(fo)) {
          const firstCond = fo.filters.first(f => isFilterCondition(f) && f.token != null) as FilterConditionOptionParsed;
          if (!Array.isArray(fo.value))
            fo.value = [fo.value].notNull();
          fo.value = (fo.value as unknown[]).map(v => parseValue(firstCond.token!, v));
        }
        return;
      }

      if (fo.token == null)
        return;

      if (fo.operation && isList(fo.operation)) {
        if (!Array.isArray(fo.value))
          fo.value = [fo.value].notNull();
        fo.value = (fo.value as unknown[]).map(v => parseValue(fo.token!, v));
      }
      else if (fo.operation && isPair(fo.operation)) {
        if (!Array.isArray(fo.value))
          fo.value = [fo.value ?? null, null];
        fo.value = (fo.value as [unknown, unknown]).map(v => v == null ? null : parseValue(fo.token!, v));
      }
      else {
        if (Array.isArray(fo.value))
          throw new Error("Unexpected array for operation " + fo.operation);
        fo.value = parseValue(fo.token, fo.value);
      }
    }

    filterOptions.forEach(fo => parseFilterValue(fo));

    const lites: Lite<Entity>[] = [];
    filterOptions.forEach(fo => collectLites(fo, lites));

    return Navigator.API.fillToStringsArray(lites);
  }

  // Every Lite sitting in a parsed filter tree, wherever the operation put it: a scalar value, an IsIn
  // list, a Between pair, or a group's own list. Named lites are passed along too — fillToStringsArray
  // is what decides there is nothing to ask for.
  function collectLites(fo: FilterOptionParsed, acc: Lite<Entity>[]): void {
    if (isFilterGroup(fo))
      fo.filters.forEach(f => collectLites(f, acc));

    for (const v of Array.isArray(fo.value) ? fo.value : [fo.value]) {
      if (v instanceof Lite)
        acc.push(v);
    }
  }

  // One scalar filter value against its token's FilterType (Signum's `parseValue`). Only the types whose
  // string form differs from the typed one are converted; String / Guid / Enum / DateTime / Time pass
  // through (an enum member rides as its NAME, which is what the server's deserializeFilterValue reads).
  function parseValue(token: QueryToken, val: unknown): unknown {
    switch (token.filterType) {
      // Signum's parseBoolean: only the two spellings the encoder writes; anything else (an empty
      // value, an already-typed boolean) is left alone.
      case "Boolean": return val === "true" || val === "True" ? true : val === "false" || val === "False" ? false : val;
      case "Integer": return typeof val === "string" ? nanToNull(parseInt(val, 10)) : val;
      case "Decimal": return typeof val === "string" ? nanToNull(parseFloat(val)) : val;
      case "Lite": return convertToLite(val as string | Lite<Entity> | Entity | null | undefined);
      case "Model": return typeof val === "string" ? (Decoder.decodeModel[token.type.getTypeName()!]?.(val) ?? val) : val;
      case "DateTime": return parseDateFilterValue(token.type.typeName, val);
      default: return val;
    }
  }


  function nanToNull(n: number): number | undefined {
    return isNaN(n) ? undefined : n;
  }

  // Signum's `convertToLite`: whatever names an entity → its Lite. A FAT lite (one carrying a retrieved
  // entity) is re-lited off that entity, so what the request sends is thin.
  function convertToLite(val: string | Lite<Entity> | Entity | null | undefined): Lite<Entity> | undefined {
    if (val == null || val === "")
      return undefined;

    if (val instanceof Lite) {
      const entity = val.entityOrNull;
      return entity != null && entity.id != null ? entity.toLite() : val;
    }

    if (val instanceof Entity)
      return val.toLite();

    if (typeof val === "string")
      return Lite.parse(val);

    throw new Error(`Impossible to convert ${String(val)} to Lite`);
  }
  // ALTEA REWRITE: Signum fetched the QueryDescription (its column token tree) from the server DTO.
  // altea builds the query's ROOT token CLIENT-SIDE: the entity-root token carries the query
  // name/type and its direct sub-tokens ARE the query's columns (generated locally by the shared
  // token model; server-only tokens fetched via TokenCache). Kept async so awaiting callers are
  // unchanged even though clientRootToken is cheap and synchronous.
  export function getQueryRoot(queryName: PseudoType): Promise<QueryToken> {
    return Promise.resolve(clientRootToken(getQueryKey(queryName)));
  }

  export function inDB<R>(entity: Entity | Lite<Entity>, token: QueryTokenString<R> | string): Promise<AddToLite<R> | null> {

    var fo: FindOptions = {
      queryName: getTypeName(entity),
      filterOptions: [{ token: "Entity", value: entity }],
      pagination: { mode: "Firsts", elementsPerPage: 1 },
      columnOptions: [{ token: token }],
      columnOptionsMode: "ReplaceAll",
    };

    return getQueryRoot(fo.queryName)
      .then(qt => parseFindOptions(fo!, qt, false))
      .then(fop => API.executeQuery(getQueryRequest(fop)))
      .then(rt => {
        if (rt.rows.length != 1)
          throw new Error(`inDB: expected exactly 1 row for ${(entity instanceof Lite ? entity : entity.toLite()).key()} but got ${rt.rows.length}`);
        return rt.rows[0].columns[0];
      });
  }

  export function inDBMany<TO extends { [name: string]: QueryTokenString<any> | string }>(entity: Entity | Lite<Entity>, tokensObject: TO): Promise<ExtractTokensObject<TO>> {

    var fo: FindOptions = {
      queryName: getTypeName(entity),
      filterOptions: [{ token: "Entity", value: entity }],
      pagination: { mode: "Firsts", elementsPerPage: 1 },
      columnOptions: Dic.getValues(tokensObject).map(a => ({ token: a })),
      columnOptionsMode: "ReplaceAll",
    };

    return getQueryRoot(fo.queryName)
      .then(qt => parseFindOptions(fo!, qt, false))
      .then(fop => API.executeQuery(getQueryRequest(fop)))
      .then(rt => {
        if (rt.rows.length != 1)
          throw new Error(`inDBMany: expected exactly 1 row for ${(entity instanceof Lite ? entity : entity.toLite()).key()} but got ${rt.rows.length}`);
        return Dic.mapObject(tokensObject, (key, value, index) => rt.rows[0].columns[index]) as ExtractTokensObject<TO>;
      });
  }

  export function inDBList<R>(entity: Entity | Lite<Entity>, token: QueryTokenString<R> | string): Promise<AddToLite<R>[]> {

    var fo: FindOptions = {
      queryName: getTypeName(entity),
      filterOptions: [{ token: "Entity", value: entity }],
      pagination: { mode: "All" },
      columnOptions: [{ token: token }],
      columnOptionsMode: "ReplaceAll",
    };

    return getQueryRoot(fo.queryName)
      .then(qt => parseFindOptions(fo!, qt, false))
      .then(fop => API.executeQuery(getQueryRequest(fop)))
      .then(rt => rt.rows.map(r => r.columns[0]).notNull());
  }

  export type AddToLite<T> = T extends Entity ? Lite<T> : T;
  export type ExtractQueryToken<T> =
    T extends QueryTokenString<infer S> ? AddToLite<S> :
    T extends TokenObject ? ExtractTokensObject<T>[] :
    T extends undefined ? undefined :
    any;

  export type ExtractTokensObject<T> = {
    [P in keyof T]: ExtractQueryToken<T[P]>;
  };

  export function useQuery(fo: FindOptions, additionalDeps?: any[], options?: APIHookOptions): ResultTable | undefined;
  export function useQuery(fo: FindOptions | null, additionalDeps?: any[], options?: APIHookOptions): ResultTable | undefined | null;
  export function useQuery(fo: FindOptions | null, additionalDeps?: any[], options?: APIHookOptions): ResultTable | undefined | null {
    return useAPI(
      signal => fo == null ? null : getResultTable(fo, signal),
      [fo && findOptionsPath(fo), ...(additionalDeps || [])],
      options);

  }

  export function useFetchLites<T extends Entity>(fo: FetchOptions<T>, additionalDeps?: React.DependencyList, options?: APIHookOptions): Lite<T>[] | undefined;
  export function useFetchLites<T extends Entity>(fo: FetchOptions<T> | null, additionalDeps?: React.DependencyList, options?: APIHookOptions): Lite<T>[] | null | undefined;
  export function useFetchLites<T extends Entity>(fo: FetchOptions<T> | null, additionalDeps?: React.DependencyList, options?: APIHookOptions): Lite<T>[] | null | undefined {
    return useAPI(() => fo && fetchLites(fo),
      [
        fo && findOptionsPath({
          queryName: fo.queryName!,
          filterOptions: fo.filterOptions,
          orderOptions: fo.orderOptions,
          pagination: fo.count == null ? { mode: "All" } : { mode: "Firsts", elementsPerPage: fo.count }
        }),
        ...additionalDeps ?? []
      ],
      options,
    );
  }

  export function useFetchEntities<T extends Entity>(fo: FetchOptions<T>, additionalDeps?: React.DependencyList, options?: APIHookOptions): T[] | undefined;
  export function useFetchEntities<T extends Entity>(fo: FetchOptions<T> | null, additionalDeps?: React.DependencyList, options?: APIHookOptions): T[] | null | undefined;
  export function useFetchEntities<T extends Entity>(fo: FetchOptions<T> | null, additionalDeps?: React.DependencyList, options?: APIHookOptions): T[] | null | undefined {
    return useAPI(() => fo && fetchEntities(fo),
      [
        fo && findOptionsPath({
          queryName: fo.queryName!,
          filterOptions: fo.filterOptions,
          orderOptions: fo.orderOptions,
          pagination: fo.count == null ? { mode: "All" } : { mode: "Firsts", elementsPerPage: fo.count }
        }),
        ...additionalDeps ?? []
      ],
      options,
    );
  }


  function typedResultsFindOptions(options: TypedResultsOptions<any>): FindOptions {
    const { resultObject, ...fo } = options;
    return {
      pagination: { mode: "All" },
      ...(fo as FindOptions),
      columnOptions: getAllColumns(resultObject),
      columnOptionsMode: "ReplaceAll",
    };
  }

  export function useTypedResults<RO extends ResultObject>(options: TypedResultsOptions<RO>, additionalDeps?: React.DependencyList, apiOptions?: APIHookOptions): ExtractTokensObject<RO>[] | undefined;
  export function useTypedResults<RO extends ResultObject>(options: TypedResultsOptions<RO> | null, additionalDeps?: React.DependencyList, apiOptions?: APIHookOptions): ExtractTokensObject<RO>[] | null | undefined;
  export function useTypedResults<RO extends ResultObject>(options: TypedResultsOptions<RO> | null, additionalDeps?: React.DependencyList, apiOptions?: APIHookOptions): ExtractTokensObject<RO>[] | null | undefined {
    return useAPI(async signal => {
      if (!options)
        return null;

      var rt = await getResultTable(typedResultsFindOptions(options), signal);

      return rt.rows.map(row => toTypedRow(options.resultObject, rt.columns, row));
    }, [options && findOptionsPath(typedResultsFindOptions(options)), ...(additionalDeps || [])], apiOptions);
  }

  function getAllColumns(tokensObject: TokenObject): ColumnOption[] {
    return Dic.getValues(tokensObject).flatMap(a => {
      if (a == undefined)
        return [];

      if (typeof a == "string" || a instanceof QueryTokenString)
        return [{ token: a }];

      return getAllColumns(a);
    });
  }

  export interface TokenObject {
    [name: string]: QueryTokenString<any> | string | TokenObject | undefined;
  }

  export function toTypedRow<TO extends TokenObject>(tokensObject: TO, columns: string[], row: ResultRow): ExtractTokensObject<TO> {
    return Dic.mapObject(tokensObject, (key, value) => {

      if (value == undefined)
        return undefined;

      var token = value.toString();

      // The row's own entity: `token()` (rootless, "") or Signum's spelling "Entity".
      if ((token == "Entity" || token == "") && row.entity)
        return row.entity;

      const index = columns.indexOf(token);

      return row.columns[index];
    }) as ExtractTokensObject<TO>;
  }

  export async function getTypedResults<RO extends ResultObject>(options: TypedResultsOptions<RO>, signal?: AbortSignal): Promise<ExtractTokensObject<RO>[]> {
    const rt = await getResultTable(typedResultsFindOptions(options), signal);

    return rt.rows.map(row => toTypedRow(options.resultObject, rt.columns, row));
  }

  export async function getTypedResultsWithPagination<RO extends ResultObject>(options: TypedResultsOptions<RO>, signal?: AbortSignal): Promise<{ totalElements?: number, rows: ExtractTokensObject<RO>[] }> {

    const rt = await getResultTable(typedResultsFindOptions(options));

    return ({
      totalElements: rt.totalElements,
      rows: rt.rows.map(row => toTypedRow(options.resultObject, rt.columns, row))
    });
  }

  export function getResultTable(fo: FindOptions, signal?: AbortSignal, defaultIncludeDefaultFilters: boolean = true): Promise<ResultTable> {

    fo = defaultNoColumnsAllRows(fo, undefined);

    return getQueryRoot(fo.queryName)
      .then(qt => parseFindOptions(fo!, qt, defaultIncludeDefaultFilters))
      .then(fop => API.executeQuery(getQueryRequest(fop), signal));
  }

  export function useInDB<R>(entity: Entity | Lite<Entity> | null, token: QueryTokenString<R> | string, additionalDeps?: any[], options?: APIHookOptions): AddToLite<R> | null | undefined {
    var resultTable = useQuery(entity == null || entity instanceof Entity && entity.isNew ? null : {
      queryName: getTypeName(entity),
      filterOptions: [{ token: "Entity", value: entity }],
      pagination: { mode: "Firsts", elementsPerPage: 1 },
      columnOptions: [{ token: token }],
      columnOptionsMode: "ReplaceAll",
    }, additionalDeps, options);

    if (entity == null)
      return null;

    if (resultTable == null)
      return undefined;

    return resultTable.rows[0]?.columns[0] ?? null;
  }



  export function useInDBMany<TO extends { [name: string]: QueryTokenString<any> | string }>(entity: Entity | Lite<Entity>, tokensObject: TO, additionalDeps?: any[], options?: APIHookOptions): ExtractTokensObject<TO> | undefined;
  export function useInDBMany<TO extends { [name: string]: QueryTokenString<any> | string }>(entity: Entity | Lite<Entity> | null, tokensObject: TO, additionalDeps?: any[], options?: APIHookOptions): ExtractTokensObject<TO> | null | undefined;
  export function useInDBMany<TO extends { [name: string]: QueryTokenString<any> | string }>(entity: Entity | Lite<Entity> | null, tokensObject: TO, additionalDeps?: any[], options?: APIHookOptions): ExtractTokensObject<TO> | null | undefined {
    var resultTable = useQuery(entity == null || entity instanceof Entity && entity.isNew ? null : {
      queryName: getTypeName(entity),
      filterOptions: [{ token: "Entity", value: entity }],
      pagination: { mode: "Firsts", elementsPerPage: 1 },
      columnOptions: Dic.getValues(tokensObject).map(a => ({ token: a })),
      columnOptionsMode: "ReplaceAll",
    }, additionalDeps, options);

    return React.useMemo(() => {

      if (entity == null)
        return null;

      if (resultTable == null)
        return undefined;

      var firstRow = resultTable.rows[0];

      return firstRow && Dic.mapObject(tokensObject, (key, value, index) => firstRow.columns[index]) as ExtractTokensObject<TO>;
    }, [entity, resultTable]);
  }


  export function useInDBList<R>(entity: Entity | Lite<Entity> | null, token: QueryTokenString<R> | string, additionalDeps?: any[], options?: APIHookOptions): AddToLite<R>[] | null | undefined {
    var resultTable = useQuery(entity == null || entity instanceof Entity && entity.isNew ? null : {
      queryName: getTypeName(entity),
      filterOptions: [{ token: "Entity", value: entity }],
      pagination: { mode: "All" },
      columnOptions: [{ token: token }],
      columnOptionsMode: "ReplaceAll",
    }, additionalDeps, options);

    return React.useMemo(() => {

      if (entity == null)
        return null;

      if (resultTable == null)
        return undefined;

      return resultTable.rows.map(r => r.columns[0]).notNull();

    }, [entity, resultTable]);
  }

  export function useFetchAllLite<T extends Entity>(type: Type<T>, deps?: any[]): Lite<T>[] | undefined {
    return useAPI(() => API.fetchAllLites({ types: getTypeName(type) }), deps ?? []) as Lite<T>[] | undefined;
  }

  export function decompress(rt: ResultTable): ResultTable {
    var rows = rt.rows;
    var columns = rt.columns;

    for (var i = 0; i < columns.length; i++) {
      var uniqueValues = rt.uniqueValues[columns[i]];

      if (uniqueValues != null) {
        for (var j = 0; j < rows.length; j++) {
          var row = rows[j];
          var index = row.columns[i] as number | null;
          if (index != null)
            row.columns[i] = uniqueValues[index];
        }
      }
    }

    return rt;
  }

  export namespace API {

    // NOTE: Signum's `fetchQueryDescription` (GET /api/query/description/:queryKey) is intentionally
    // ABSENT. altea builds the query root token CLIENT-SIDE from registered entity metadata (see
    // getQueryRoot), so there is no QueryDescription DTO to fetch and no server route for one.

    /**
     * Signum's `fetchQueryEntity` — the QueryEntity ROW behind a query key.
     *
     * Needed whenever a client BUILDS an entity that references a query (a new UserQuery, a new
     * ExcelReport): the FK is the row, not the key. Signum reads it from a client-side cache of every
     * QueryEntity; altea asks the server, which is also where the query's authorization is.
     */
    export function fetchQueryEntity(queryKey: string): Promise<QueryEntity> {
      return ajaxGet({ url: "/api/query/queryEntity/" + queryKey });
    }


    /**
     * A TimeSeries request run as ONE `AsOf` query PER DATE in the series, combined into a single
     * ResultTable with the date prepended as the `TimeSeries` column.
     *
     * This is the only TimeSeries path that works: the server's `parseSystemTime` accepts `AsOf` and
     * REJECTS `TimeSeries`, so `splitQueries` is not an optimisation here as it is in Signum (where it
     * trades one `GetDatesInRange`-joined query for N simple ones) — it is the whole feature. The
     * unsplit path needs the server half, which is unported (see port/OpenQuestions.md).
     *
     * The SERIES itself is `data/dynamicQuery/timeSeriesDates` — its own module so the arithmetic can be
     * tested headless, and where the three divergences from Signum's luxon walk are recorded (the series
     * includes `endDate`, matching the `GetDatesInRange` SQL; it is ANCHORED rather than accumulated, so
     * a month-end series does not drift; `Quarter` is 3 months).
     *
     * The per-step page size is `timeSeriesMaxRowsPerStep`, and the combined table reports
     * `pagination: { mode: "All" }` — it is not a window onto a larger set, it IS the whole series.
     *
     * **Each step is decompressed ONCE.** Signum writes `decompress(await executeQuery(...))` while its
     * `executeQuery` already decompresses, and `decompress` is not idempotent — it substitutes
     * `row.columns[i]` from `uniqueValues` without clearing them, so a second pass re-indexes with the
     * real value. That is a Signum bug, not a step this port dropped; do not "restore" the call.
     */
    export async function executeQuerySplitTimeSeries(request: QueryRequest, signal?: AbortSignal): Promise<ResultTable> {
      const st = request.systemTime!;
      const timeSeries = QueryTokenString.timeSeries.token;

      const dates = timeSeriesDates(st);

      // The TimeSeries column is what this executor SUPPLIES, so it is stripped from each per-date
      // request: asking the server for it would be asking for a token its AsOf mode cannot resolve.
      const perDate = (dt: string): QueryRequest => ({
        queryKey: request.queryKey,
        filters: request.filters,
        columns: request.columns.filter(a => a.token != timeSeries),
        orders: request.orders.filter(a => a.token != timeSeries),
        systemTime: { mode: "AsOf", startDate: dt },
        groupResults: request.groupResults,
        pagination: { mode: "Firsts", elementsPerPage: st.timeSeriesMaxRowsPerStep },
      });

      const notifyOptions: NotifyOptions = { text: "", type: "loading", priority: 10 };
      const resultTables: { timeSerie: string, rt: ResultTable }[] = [];

      try {
        for (let i = 0; i < dates.length; i++) {
          // Sequential on purpose, as in Signum: N steps is unbounded (a per-millisecond series over an
          // hour is 3.6M), so firing them together would open a request per date.
          resultTables.push({ timeSerie: dates[i], rt: await executeQuery(perDate(dates[i]), signal) });

          notifyOptions.text = JavascriptMessage.loading.niceToString() + ` [${i + 1}/${dates.length}]`;
          Notify.getSingleton()?.notifyTimeout(notifyOptions);
        }
      } finally {
        // In a `finally` so an abort or a failed step does not leave the loading toast up for good —
        // Signum removes it only on the success path.
        Notify.getSingleton()?.remove(notifyOptions);
      }

      // Whether the caller ASKED for the date: with no TimeSeries column the rows are concatenated as
      // they came back, and each date's block is simply contiguous.
      const wantsDate = request.columns.some(a => a.token == timeSeries);

      return {
        columns: wantsDate ? [timeSeries, ...resultTables.first().rt.columns] : resultTables.first().rt.columns,
        uniqueValues: {},
        rows: wantsDate
          ? resultTables.flatMap(a => a.rt.rows.map(row => ({ entity: row.entity, columns: [a.timeSerie, ...row.columns] })))
          : resultTables.flatMap(a => a.rt.rows),
        totalElements: resultTables.sum(a => a.rt.totalElements ?? 0),
        pagination: { mode: "All" },
      };
    }



    export function executeQuery(request: QueryRequest, signal?: AbortSignal): Promise<ResultTable> {
      if (request.systemTime?.mode == "TimeSeries" && request.systemTime.splitQueries) {
        return executeQuerySplitTimeSeries(request, signal);
      }

      return ajaxPost<ResultTable>({ url: "/api/query/executeQuery/" + request.queryKey, signal }, request)
        .then(rt => decompress(rt));
    }

    export function queryValue(request: QueryValueRequest, avoidNotifyPendingRequest: boolean | undefined = undefined, signal?: AbortSignal): Promise<any> {
      return ajaxPost({ url: "/api/query/queryValue/" + request.queryKey, avoidNotifyPendingRequests: avoidNotifyPendingRequest, signal }, request);
    }

    export function fetchLites(request: QueryEntitiesRequest): Promise<Lite<Entity>[]> {
      return ajaxPost({ url: "/api/query/lites/" + request.queryKey }, request);
    }

    export function fetchEntities(request: QueryEntitiesRequest): Promise<Entity[]> {
      return ajaxPost({ url: "/api/query/entities/" + request.queryKey }, request);
    }

    export function fetchAllLites(request: { types: string }): Promise<Lite<Entity>[]> {
      return ajaxGet({
        url: "/api/query/allLites?" + QueryString.stringify(request)
      });
    }

    export function findTypeLike(request: { subString: string, count: number }): Promise<Lite<TypeEntity>[]> {
      return ajaxGet({
        url: "/api/query/findTypeLike?" + QueryString.stringify(request)
      });
    }

    export function findLiteLike(request: AutocompleteRequest, signal?: AbortSignal): Promise<Lite<Entity>[]> {
      return ajaxGet({ url: "/api/query/findLiteLike?" + QueryString.stringify({ ...request }), signal });
    }


    export interface AutocompleteRequest {
      types: string;
      subString: string;
      count: number;
    }
  }



  function shouldIgnoreValues(pinned?: PinnedFilter | null) {
    return pinned != null && (pinned.active == "Always" || pinned.active == "WhenHasValue");
  }

  export namespace Encoder {



    export function encodeFilters(query: any, filterOptions?: FilterOption[], prefix?: string): void {

      var i: number = 0;

      function encodeFilter(fo: FilterOption, identation: number, ignoreValues: boolean) {
        var identSuffix = identation == 0 ? "" : ("_" + identation);

        var index = i++;

        if (fo.pinned) {
          var p = fo.pinned;
          query[(prefix ?? "") + "filterPinned" + index + identSuffix] = scapeTilde(typeof p.label == "function" ? p.label() : p.label ?? "") +
            "~" + (p.column == null ? "" : p.column) + (p.colSpan == null ? "" : ("." + p.colSpan)) +
            "~" + (p.row == null ? "" : p.row) +
            "~" + PinnedFilterActive[p.active ?? "Always"] + // altea: numeric enum gives the ordinal (Signum's .values().indexOf)
            "~" + (p.splitValue ? 1 : 0);
        }


        if (isFilterGroup(fo)) {
          query[(prefix ?? "") + "filter" + index + identSuffix] = (fo.token ?? "") + "~" + (fo.groupOperation) + "~" + (ignoreValues ? "" : stringValue(fo.value));

          fo.filters.notNull().forEach(f => encodeFilter(f, identation + 1, ignoreValues || shouldIgnoreValues(fo.pinned)));
        } else {
          query[(prefix ?? "") + "filter" + index + identSuffix] = fo.token + "~" + (fo.operation ?? "EqualTo") + "~" + (ignoreValues ? "" : stringValue(fo.value));
        }

      }

      if (filterOptions)
        filterOptions.forEach(fo => encodeFilter(fo, 0, false));
    }

    export function encodeOrders(query: any, orderOptions?: OrderOption[], prefix?: string): void {
      if (orderOptions)
        orderOptions.forEach((oo, i) => query[(prefix ?? "") + "order" + i] = (oo.orderType == "Descending" ? "-" : "") + oo.token);
    }

    export function encodeColumns(query: any, columnOptions?: ColumnOption[], prefix?: string): void {
      if (columnOptions) {
        columnOptions.forEach((co, i) => {

          var displayName = co.hiddenColumn ? HIDDEN :
            co.displayName ? scapeTilde(typeof co.displayName == "function" ? co.displayName() : co.displayName) :
              undefined;

          query[(prefix ?? "") + "column" + i] = co.token + (displayName ? ("~" + displayName) : "");
          if (co.summaryToken)
            query[(prefix ?? "") + "summary" + i] = co.summaryToken.toString();
          if (co.combineRows)
            query[(prefix ?? "") + "combine" + i] = co.combineRows == "EqualValue" ? "V" : "E";
        });
      }
    }

    export const encodeModel: { [typeName: string]: (model: any) => string } = {};

    export function stringValue(value: any): string {

      if (value == undefined)
        return "";

      if (Array.isArray(value))
        return value.notNull().map(a => stringValue(a)).join("~");

      if (value instanceof Entity)
        value = value.toLite(value.isNew);

      if (value instanceof Lite)
        return value.key();

      if (value instanceof ModelEntity) {
        return encodeModel[getTypeName(value)](value);
      }

      return scapeTilde(value.toString());
    }

    export function scapeTilde(str: string): string {
      if (str == undefined)
        return "";

      return str.replace("~", "#|#");
    }
  }




  const HIDDEN = "__";

  export namespace Decoder {

    export const decodeModel: { [typeName: string]: (string: any) => ModelEntity | null } = {};


    interface FilterPart {
      order: number;
      identation: number;
      value: string;
    };

    export function filterInOrder(query: any, prefix: string): FilterPart[] {
      const regex = new RegExp("^" + prefix + "(\\d*)(_(\\d*))?$");

      return Dic.getKeys(query)
        .map(s => regex.exec(s))
        .filter(r => !!r)
        .map(m => ({ order: parseInt(m![1]), identation: parseInt(m![3] ?? "0"), value: query[m![0]] }))
        .orderBy(a => a.order);
    }

    export function decodeFilters(query: any, prefix?: string): FilterOption[] {

      function parsePinnedFilter(str: string): PinnedFilter {
        var parts = str.split("~");
        var col = parts[1];
        // A pinned filter with a colSpan but no column is written "~.1~" (and older links carry "NaN.1"):
        // a part that is not a number is no column, not NaN.
        const intOrUndefined = (s: string) => { const n = parseInt(s); return isNaN(n) ? undefined : n; };
        return ({
          label: unscapeTildes(parts[0]),
          column: col.includes(".") ? intOrUndefined(col.before(".")) : intOrUndefined(col),
          colSpan: col.includes(".") ? intOrUndefined(col.after(".")) : undefined,
          row: parts[2].length ? parseInt(parts[2]) : undefined,
          active: parseInt(parts[3]) == 0 ? undefined : PinnedFilterActive[parseInt(parts[3])] as PinnedFilterActiveKeys,
          splitValue: parseInt(parts[4]) == 0 ? undefined : Boolean(parseInt(parts[4])),
        });
      }


      function toFilterList(filters: FilterPart[], identation: number, ignoreValues: boolean): FilterOption[] {

        return filters.groupWhen(a => a.identation == identation).map(gr => {

          var identSuffix = identation == 0 ? "" : ("_" + identation);

          var pinnedText = query[(prefix ?? "") + "filterPinned" + gr.key.order + identSuffix] as string;

          var pinned = pinnedText == undefined ? null : parsePinnedFilter(pinnedText);

          const parts = gr.key.value.split("~");

          if (parts[1] in FilterOperation) {
            var operation = parts[1] as FilterOperationKeys;
            return ({
              token: parts[0],
              operation: operation,
              value: ignoreValues ? null :
                isPair(operation) ? parts.slice(2).map(a => unscapeTildes(a) ?? null) :
                  isList(operation) ? parts.slice(2).map(a => unscapeTildes(a)).notNull() :
                    unscapeTildes(parts[2]),
              pinned: pinned,
            }) as FilterConditionOption
          } else {
            const filters = toFilterList(gr.elements, identation + 1, ignoreValues || shouldIgnoreValues(pinned));
            return ({
              token: parts[0] == null || parts[0].length == 0 ? null : parts[0],
              groupOperation: parts[1] as FilterGroupOperationKeys,
              value: ignoreValues ? null :
                isGroupList({ filters }) ? parts.slice(2).map(a => unscapeTildes(a)).notNull() :
                  unscapeTildes(parts[2]),
              pinned: pinned,
              filters,
            }) as FilterGroupOption;
          }
        });
      }

      return toFilterList(filterInOrder(query, (prefix ?? "") + "filter"), 0, false)
    }

    export function unscapeTildes(str: string | undefined): string | undefined {
      if (!str)
        return undefined;

      return str.replace("#|#", "~");
    }

    export function valuesInOrder(query: any, prefix: string): { index: number, value: string }[] {
      const regex = new RegExp("^" + prefix + "(\\d*)$");

      return Dic.getKeys(query).map(s => regex.exec(s))
        .filter(r => !!r)
        .map(r => ({ index: parseInt(r![1]), value: query[r![0]] }))
        .orderBy(a => a.index);
    }

    export function decodeOrders(query: any, prefix?: string): OrderOption[] {
      return valuesInOrder(query, (prefix ?? "") + "order").map(p => ({
        orderType: p.value[0] == "-" ? "Descending" : "Ascending",
        token: p.value[0] == "-" ? p.value.tryAfter("-") : p.value
      } as OrderOption));
    }


    export function decodeColumns(query: any, prefix?: string): ColumnOption[] {
      var summary = valuesInOrder(query, (prefix ?? "") + "summary");
      var combine = valuesInOrder(query, (prefix ?? "") + "combine");

      return valuesInOrder(query, (prefix ?? "") + "column").map(p => {

        var displayName = unscapeTildes(p.value.tryAfter("~"));

        var token = p.value.tryBefore("~") ?? p.value;
        var comb = combine.firstOrNull(a => a.index == p.index)?.value;
        return softCast<ColumnOption>({
          token: token,
          displayName: displayName == HIDDEN ? undefined : displayName,
          hiddenColumn: displayName == HIDDEN ? true : undefined,
          summaryToken: summary.firstOrNull(a => a.index == p.index)?.value,
          combineRows: comb == "V" ? "EqualValue" : comb == "E" ? "EqualEntity" : undefined,
        });
      });
    }
  }


  export namespace ButtonBarQuery {

    interface ButtonBarQueryContext {
      searchControl: SearchControlLoaded;
      findOptions: FindOptionsParsed;
    }

    // In `AppContext.clientState` rather than a module-level array — see the note on Navigator's
    // entitySettings. Seven modules push their SearchControl toolbar buttons here from `start()`, so a
    // second registration run would show each of them twice.
    export function onButtonBarElements(): ((ctx: ButtonBarQueryContext) => ButtonBarElement | undefined)[] {
      return AppContext.clientState.finderButtonBar ??= [];
    }

    export function getButtonBarElements(ctx: ButtonBarQueryContext): ButtonBarElement[] {
      return onButtonBarElements().map(f => f(ctx)).filter(a => a != undefined).map(a => a as ButtonBarElement);
    }

    export function clearButtonBarElements(): void {
      AppContext.clientState.finderButtonBar = undefined;
    }

  }

  /**
   * GLOBAL "why is this empty" explanations, consulted by SearchControlLoaded when a search returned no
   * rows and the per-query `QuerySettings.noResultMessage` said nothing. The first handler that returns
   * something wins; `undefined` from all of them falls back to plain "No results found".
   *
   * DIVERGENCE from Signum, which has only the per-query hook and writes it onto each type's QuerySettings
   * during `AuthAdminClient.start`. That is not reachable here: altea fetches the reflection metadata blob
   * AFTER the client modules have registered (MainPublic's `reload()`), so at `start()` nothing yet knows
   * which types the current role is restricted on — and the answer changes again on every login. A handler
   * registered here reads the blob at RENDER time, so it is right for whoever is logged in now.
   *
   * Lives in `AppContext.clientState` like the button bar above, so `newClientState()` on a credential
   * change drops it and re-registration cannot double it up.
   */
  export function onNoResultMessage(): ((searchControl: SearchControlLoaded) => React.ReactElement | string | undefined)[] {
    return AppContext.clientState.finderNoResultMessage ??= [];
  }

  export function getNoResultMessage(searchControl: SearchControlLoaded): React.ReactElement | string | undefined {
    for (const handler of onNoResultMessage()) {
      const node = handler(searchControl);
      if (node !== undefined)
        return node;
    }
    return undefined;
  }



  export interface QuerySettings {
    queryName: PseudoType;
    // The columns shown by default (Signum's [query columns]); build with
    // cb.configure(Type).withQuerySettings(token => ({ defaultColumns: [token(a => a.name), ...] })).
    // When unset, the first 5 non-collection columns are used. Entries are token keys /
    // QueryTokenStrings, resolved case-insensitively.
    defaultColumns?: (string | QueryTokenString<any>)[];
    pagination?: Pagination;
    allowSystemTime?: boolean;
    defaultOrders?: OrderOption[];
    defaultOrdersAutocomplete?: OrderOption[];
    defaultFilters?: FilterOption[];
    defaultAggregates?: ColumnOption[];
    hiddenColumns?: ColumnOption[];
    formatters?: { [token: string]: CellFormatter };
    rowAttributes?: (row: ResultRow, searchControl: SearchControlLoaded) => React.HTMLAttributes<HTMLTableRowElement> | undefined;
    entityFormatter?: EntityFormatter;
    inPlaceNavigation?: boolean;
    modalSize?: BsSize;
    showContextMenu?: (fop: FindOptionsParsed) => boolean | "Basic";
    allowCreate?: boolean;
    allowSelection?: boolean;
    getViewPromise?: (e: ModifiableEntity | null) => (undefined | string | ViewPromise<ModifiableEntity>);
    onDoubleClick?: (e: React.MouseEvent<any>, row: ResultRow, columns: string[], sc?: SearchControlLoaded) => void;
    simpleFilterBuilder?: (sfbc: SimpleFilterBuilderContext) => React.ReactElement | undefined;
    onFind?: (fo: FindOptions, mo?: ModalFindOptions) => Promise<Lite<Entity> | undefined>;
    onFindMany?: (fo: FindOptions, mo?: ModalFindOptions) => Promise<Lite<Entity>[] | undefined>;
    onExplore?: (fo: FindOptions, mo?: ModalFindOptions) => Promise<void>;
    extraButtons?: (searchControl: SearchControlLoaded) => (ButtonBarElement | null | undefined | false)[];
    noResultMessage?: (searchControl: SearchControlLoaded) => React.ReactElement | string | undefined;
    customGetPropsFromFilter?: (filters: FilterOptionParsed[]) => Promise<any>;
    mobileOptions?: (fop: FindOptionsParsed) => SearchControlMobileOptions;
    markRowsColumn?: string;
  }


  export interface SimpleFilterBuilderContext {
    queryToken: QueryToken;
    initialFilterOptions: FilterOptionParsed[];
    search: () => void;
    searchControl?: SearchControlLoaded
  }



  // The concrete rule sets (cell / entity / quick / filter-value formatters) live in ./FinderRules
  // (Signum's FinderRules.tsx), imported at the top of this file. This slim indirection object keeps the
  // existing FinderRules.init*() call sites (const initializers + resetFormatRules) unchanged, and routes
  // initFilterValueFormatRules through the provider so a swapped-in provider survives resetFormatRules.
  // Only the rule TYPES + classes below (FormatRule / CellFormatter / EntityFormatter / EntityFormatRule /
  // QuickFilterRule / FilterValueFormatter) stay in this file.
  const FinderRules = {
    initFormatRules,
    initEntityFormatRules,
    initQuickFilterRules,
    initFilterValueFormatRules: (): FilterValueFormatter[] => filterValueFormatRulesProvider(),
  };

  export function isSystemVersioned(rt?: TypeReference): boolean {
    return rt != null && rt.typeInfos().some(ti => ti.systemVersioned != null)
  }

  interface GetFormatterOptions {
    unit?: string | null;
    format?: string;
  }

  export function getCellFormatter(qs: QuerySettings | undefined, qt: QueryToken, sc: SearchControlLoaded | undefined, options?: GetFormatterOptions): CellFormatter {

    const result = qs?.formatters && qs.formatters[qt.fullKey()];

    if (result)
      return result;

    const prRoute = registeredPropertyFormatters()[qt.getPropertyRoute()?.toString() ?? ""];
    if (prRoute)
      return prRoute;

    const rule = formatRules().filter(a => a.isApplicable(qt, sc, options)).last("FormatRules");

    return rule.formatter(qt, sc, options);
  }

  export function resetFormatRules(): void {
    AppContext.clientState.finderRules = undefined;
  }

  export interface FormatRule {
    name: string;
    formatter: (column: QueryToken, sc: SearchControlLoaded | undefined, opts: GetFormatterOptions | undefined) => CellFormatter;
    isApplicable: (column: QueryToken, sc: SearchControlLoaded | undefined, opts: GetFormatterOptions | undefined) => boolean;
  }

  export class CellFormatter {
    constructor(
      public formatter: (cell: any, ctx: CellFormatterContext, column: ColumnParsed) => React.ReactElement | string | null | undefined,
      public fillWidth: boolean,
      public cellClass?: string) {
    }
  }

  export interface CellFormatterContext {
    refresh?: () => void;
    systemTime?: SystemTime;
    columns: string[];
    row: ResultRow;
    rowIndex: number;
    searchControl?: SearchControlLoaded
  }

  /**
   * The four RULE lists + the per-property formatter map, in `AppContext.clientState` rather than in
   * module-level arrays — see the note on Navigator's entitySettings. The slice is SEEDED from
   * `FinderRules.init*Rules()` on first read, so dropping it restores exactly the core rules (what
   * `resetFormatRules` used to do by hand) and the extras that module `start()` calls push are re-added
   * when the host re-runs its registration bundle. Without this a second run would push, say, the Html and
   * Markdown cell formatters twice.
   */
  function rulesState(): FinderRulesClientState {
    return AppContext.clientState.finderRules ??= {
      formatRules: FinderRules.initFormatRules(),
      entityFormatRules: FinderRules.initEntityFormatRules(),
      quickFilterRules: FinderRules.initQuickFilterRules(),
      filterValueFormatRules: FinderRules.initFilterValueFormatRules(),
      registeredPropertyFormatters: {},
    };
  }

  export function registeredPropertyFormatters(): { [typeAndProperty: string]: CellFormatter } {
    return rulesState().registeredPropertyFormatters;
  }

  export function registerPropertyFormatter(pr: PropertyRoute | string/*For expressions*/ | undefined, formater: CellFormatter): void {
    if (pr == null)
      return;
    registeredPropertyFormatters()[pr.toString()] = formater;
  }

  export function formatRules(): FormatRule[] { return rulesState().formatRules; }

  export interface EntityFormatRule {
    name: string;
    formatter: EntityFormatter;
    isApplicable: (sc: SearchControlLoaded | undefined) => boolean;
  }

  export class EntityFormatter {
    constructor(
      public formatter: (ctx: CellFormatterContext) => React.ReactElement | string | null | undefined,
      public cellClass?: string) {
    }
  }

  export function entityFormatRules(): EntityFormatRule[] { return rulesState().entityFormatRules; }

  export interface QuickFilterRule {
    name: string
    applicable: (qt: QueryToken, cellValue: unknown, sc: SearchControlLoaded) => boolean;
    execute: (qt: QueryToken, cellValue: unknown, sc: SearchControlLoaded) => Promise<boolean>;
  }

  export function quickFilterRules(): QuickFilterRule[] { return rulesState().quickFilterRules; }

  export interface FilterFormatterContext {
    ctx: TypeContext<any>;
    label?: string;
    mandatory?: boolean;
    forceNullable?: boolean;
    queryToken: QueryToken;
    filterOptions: FilterOptionParsed[];
    handleValueChange: (f: FilterOptionParsed, avoidSearch?: boolean) => void;
  }


  export interface FilterValueFormatter {
    name: string
    applicable: (f: FilterOptionParsed, ffc: FilterFormatterContext) => boolean;
    renderValue: (f: FilterOptionParsed, ffc: FilterFormatterContext) => React.ReactElement;
  }

  // The default filter-value editors live in ./FinderRules (Signum's FinderRules.tsx): they render Lines
  // (AutoLine/EntityLine/…) which import Finder, so keeping them in a separate module keeps this file free
  // of a self-referential Lines import. Finder imports that module for its `initFilterValueFormatRules`
  // and installs it as the provider here, so `import { Finder }` is enough to get the editors — no extra
  // side-effect import needed at app startup. A provider (not a one-off push) lets resetFormatRules re-read
  // them. Safe despite the Finder→FinderRules→Lines cycle: the Lines only touch Finder inside render-time
  // functions, and FinderRules exposes a plain init function (no top-level Finder mutation).
  export let filterValueFormatRulesProvider: () => FilterValueFormatter[] = defaultFilterValueFormatRules;

  export function filterValueFormatRules(): FilterValueFormatter[] { return rulesState().filterValueFormatRules; }

  export function renderFilterValue(f: FilterOptionParsed, ffc: FilterFormatterContext): React.ReactElement<any, string | React.JSXElementConstructor<any>> {
    var rule = filterValueFormatRules().last(r => r.applicable(f, ffc));
    return rule.renderValue(f, ffc);
  }

  export interface DomainRegistryEntry {
    type: Type<any>;
    getDomainField: (e: any) => any;
    extraFilters?: (queryKey: string) => (FilterOption | null | undefined)[] | undefined;
  }

  export const domainRegistry: Map<string, DomainRegistryEntry> = new Map<string, DomainRegistryEntry>();

  /**
   * Restricts the entities offered when this type is used as a filter VALUE.
   * @param getDomainField the field the candidates have to share with the query being filtered. Either a
   * reference or a simple value like an enum.
   * @param extraFilters further restrictions, by the key of that query. Unlike the domain they apply even
   * when the query carries no domain filter.
   */
  export function registerDomainForTokens<T extends Entity, D extends Entity = Entity>(type: Type<T>, getDomainField: (a: T) => Lite<D> | string | number | null | undefined,
    extraFilters?: (queryKey: string) => (FilterOption | null | undefined)[] | undefined): void {
    domainRegistry.set(getTypeName(type), { type, getDomainField, extraFilters });
  }
}
