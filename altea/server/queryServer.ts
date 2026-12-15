// The query HTTP API (Signum's QueriesController.cs), on altea's typed `ws` wrapper (./webApi).
// Register on a SchemaBuilder's webBuilder alongside EntitiesServer:
//   if (sb.webBuilder) QueryServer.start(sb.webBuilder);
//
// The contract that crosses here:
//   - executeQuery — the client POSTs a wire QueryRequest (string tokens, filters, orders,
//     pagination — entities/dynamicQuery/queryRequest); the server PARSES it into the engine's
//     QueryRequest (parsed QueryTokens), runs it, and serialises the ResultTable back through the
//     entity Serializer (res.jsonTyped) so the lites/values in the rows go out in wire form.

import { Entity } from "../data/entity";
import { QueryEntity } from "../data/queryEntity";
import { Temporal, Decimal } from "../data/basics";
import { Enum } from "../data/enum";
import { SubTokensOptionsAll, IndexerContainerToken, getSubTokens } from "../data/dynamicQuery/tokens";
import { AggregateToken } from "../data/dynamicQuery/tokens/aggregateToken";
import { serializeServerToken, type ServerTokenJson } from "../data/dynamicQuery/tokenSerializer";
import type { SubTokensOptions } from "../data/dynamicQuery/tokens/queryToken";
import { reflectionDefaultColumns } from "../data/dynamicQuery/defaultColumns";
import type { QueryTokensRequest, QueryTokensJson } from "../data/dynamicQuery/queryTokensWire";
import { queryTokenToJson, requestedSubTokensToJson } from "./dynamicQuery/queryTokensJson";
import type { QueryName } from "../data/dynamicQuery/queryUtils";
import type { QueryToken } from "../data/dynamicQuery/tokens";
import type {
    QueryRequest as WireQueryRequest, ResultTable as WireResultTable,
    QueryValueRequest as WireQueryValueRequest, QueryEntitiesRequest as WireQueryEntitiesRequest,
    FilterRequest, Pagination as WirePagination, SystemTime as WireSystemTime,
} from "../data/dynamicQuery/queryRequest";
import { QueryLogic } from "./dynamicQuery/queryLogic";
import { getKey } from "../data/dynamicQuery/queryUtils";
import {
    QueryRequest, Column, Order, type Filter, FilterCondition, FilterGroup, Pagination,
    FilterOperationKeys, type FilterGroupOperationKeys, type OrderTypeKeys,
} from "./dynamicQuery/requests";
import type { ResultTable } from "./dynamicQuery/resultTable";
import { SystemTime, SystemTimeJoinModeKeys } from "./systemTime";
import { WebBuilder, CustomType } from "./webApi";
import type { Lite } from "../data/lite";
import { resolveType, resolveCleanType } from "../data/registration";
import { retrieveFromListOfLite } from "./Database";

export namespace QueryServer {

    export function start(ws: WebBuilder): void {

        // GET /api/query/queryEntity/:queryKey — the QueryEntity ROW for a key (Signum's
        // `QueryController.GetQueryEntity`, which its client reads through `Finder.API.fetchQueryEntity`).
        //
        // A client needs it whenever it BUILDS an entity that references a query — a new UserQuery, a new
        // ExcelReport — because the FK is the row, not the key. Looked up by KEY directly:
        // entity-type queries ("Order") are seeded as QueryEntity rows but are NOT in queryNamesByKey
        // (they resolve on demand through resolveCleanType), so tryGetQueryEntityByKey is the right
        // accessor. The gate is the QUERY's own authorization — someone who may not see the query has no
        // business naming it.
        ws.get("/api/query/queryEntity/:queryKey",
            { params: CustomType<{ queryKey: string }>(), res: QueryEntity },
            async (req, res) => {
                const queryName = QueryLogic.tryToQueryName(req.params.queryKey);
                const qe = QueryLogic.tryGetQueryEntityByKey(req.params.queryKey);
                if (qe == undefined) {
                    res.status(404).json({ error: `Query '${req.params.queryKey}' not found` });
                    return;
                }
                if (queryName != undefined)
                    await QueryLogic.assertQueryAllowedHook?.(queryName, true);
                res.jsonTyped(qe);
            });

        // POST /api/query/executeQuery/:queryKey — run a query request → ResultTable (Signum's
        // QueryController.ExecuteQuery). The row entity + column values (lites/entities/dates) are
        // serialised through the entity Serializer by res.jsonTyped.
        ws.post("/api/query/executeQuery/:queryKey",
            { params: CustomType<{ queryKey: string }>(), req: CustomType<WireQueryRequest>(), res: CustomType<WireResultTable>() },
            async (req, res) => {
                const wire = await req.jsonTyped() as WireQueryRequest;
                await warmTokens(resolveQueryName(wire.queryKey), requestTokenStrings(wire));
                const request = parseQueryRequest(wire);
                // Query authorization (Signum's AssertQueryAllowed, fullScreen:false → blocks only None).
                await QueryLogic.assertQueryAllowedHook?.(request.queryName, false);
                // `req.cancellation` is Signum's trailing `CancellationToken` parameter: a SearchControl
                // aborts its fetch on every keystroke that changes a filter, and without this the superseded
                // run keeps querying to the end for a response nobody will read.
                const rt = await QueryLogic.queries.executeQueryAsync(request, req.cancellation);
                const wireTable = toWireResultTable(rt, wire);
                // `?includeTokens=true`: each column described, for a client that cannot build tokens
                // (altea-cli) and needs a column's type, format and unit to print its values.
                if (req.query?.["includeTokens"] === "true")
                    wireTable.columnTokens = rt.columns.map(c => queryTokenToJson(c.token, { options: SubTokensOptionsAll, autoExpand: false }));
                res.jsonTyped(wireTable);
            });

        // POST /api/query/queryTokens/:queryKey — a query's tokens DESCRIBED (data/dynamicQuery/
        // queryTokensWire), for a client that cannot build them from compiled classes (altea-cli). The root's
        // sub-tokens, or those of `token`; an auto-expanded one carries its own, nested.
        ws.post("/api/query/queryTokens/:queryKey",
            { params: CustomType<{ queryKey: string }>(), req: CustomType<QueryTokensRequest>(), res: CustomType<QueryTokensJson>() },
            async (req, res) => {
                const body = (await req.jsonTyped() as QueryTokensRequest | undefined) ?? {};
                const queryName = resolveQueryName(req.params.queryKey);
                await QueryLogic.assertQueryAllowedHook?.(queryName, false);
                const options = (body.options ?? SubTokensOptionsAll) as SubTokensOptions;
                const opts = { options, autoExpand: body.autoExpand ?? true };
                const root = QueryLogic.getRootToken(queryName);
                const token = body.token == null || body.token === ""
                    ? root
                    : await QueryLogic.getTokenAsync(queryName, body.token, options);
                const result: QueryTokensJson = {
                    queryKey: req.params.queryKey,
                    niceName: root.niceName(),
                    subTokens: requestedSubTokensToJson(token, opts),
                };
                if (token === root)
                    result.columns = reflectionDefaultColumns(root).map(c => queryTokenToJson(c, { options, autoExpand: false }));
                res.json(result);
            });

        // POST /api/query/indexerTokens/:queryKey — the children of an expression-with-parameter container
        // (`[Tag]` → `[Tag].[Urgent]`, …): the one kind of sub-token the metadata blob cannot enumerate,
        // because its keys are listed at runtime. Signum's /api/query/subTokens, narrowed to that case.
        ws.post("/api/query/indexerTokens/:queryKey",
            { params: CustomType<{ queryKey: string }>(), req: CustomType<{ token: string }>(), res: CustomType<ServerTokenJson[]>() },
            async (req, res) => {
                const wire = await req.jsonTyped() as { token: string };
                const queryName = resolveQueryName(req.params.queryKey);
                await QueryLogic.assertQueryAllowedHook?.(queryName, false);
                const container = await QueryLogic.getTokenAsync(queryName, wire.token, SubTokensOptionsAll);
                if (!(container instanceof IndexerContainerToken))
                    throw new Error(`'${wire.token}' is not an expression-with-parameter container`);
                res.jsonTyped((await getSubTokens(container, SubTokensOptionsAll)).map(serializeServerToken));
            });

        // POST /api/query/lites/:queryKey and /api/query/entities/:queryKey — the rows of a query as lites, or
        // retrieved, for its filters and orders and an optional top (Signum's QueryController.Lites /
        // Entities, behind Finder.fetchLites / fetchEntities). Authorized as executeQuery is.
        ws.post("/api/query/lites/:queryKey",
            { params: CustomType<{ queryKey: string }>(), req: CustomType<WireQueryEntitiesRequest>(), res: CustomType<Lite<Entity>[]>() },
            async (req, res) => {
                res.jsonTyped(await queryLites(await req.jsonTyped() as WireQueryEntitiesRequest, req.cancellation));
            });

        ws.post("/api/query/entities/:queryKey",
            { params: CustomType<{ queryKey: string }>(), req: CustomType<WireQueryEntitiesRequest>(), res: CustomType<Entity[]>() },
            async (req, res) => {
                const lites = await queryLites(await req.jsonTyped() as WireQueryEntitiesRequest, req.cancellation);
                const byKey = new Map((await retrieveFromListOfLite(lites)).map(e => [e.toLite().key(), e]));
                res.jsonTyped(lites.map(l => byKey.get(l.key())).filter(e => e != undefined));
            });

        // GET /api/query/allLites?types=A,B — every lite of those types (Signum's QueryController.AllLites,
        // behind Finder.API.fetchAllLites: an EntityMultiSelect / EntityCombo with no findOptions). Each type
        // goes through its own query, so query authorization and type conditions apply.
        ws.get("/api/query/allLites",
            { res: CustomType<Lite<Entity>[]>() },
            async (req, res) => {
                const types = String(req.query["types"] ?? "").split(",").map(t => t.trim()).filter(t => t !== "");
                const result: Lite<Entity>[] = [];
                for (const name of types) {
                    const type = resolveType(name) ?? resolveCleanType(name);
                    if (type == undefined)
                        throw new Error(`Type '${name}' not found`);
                    const queryName = resolveQueryName(getKey(type as QueryName));
                    await QueryLogic.assertQueryAllowedHook?.(queryName, false);
                    const rt = await QueryLogic.queries.executeQueryAsync(
                        new QueryRequest(queryName, [], [], [], new Pagination.All(), false), req.cancellation);
                    result.push(...rt.rows.map(r => r.entity as Lite<Entity>));
                }
                res.jsonTyped(result);
            });

        // POST /api/query/queryValue/:queryKey — a value for a query (Signum's QueryController.QueryValue /
        // AutoDynamicQueryCore.ExecuteQueryValue): with no `valueToken` the row COUNT (what SearchValue /
        // SearchValueLine request by default); with a plain token its value — the single row's, or every
        // row's when `multipleValues`. An AGGREGATE `valueToken` (Sum/Min/Max of a column) is not wired yet:
        // it needs the aggregate-token executor.
        ws.post("/api/query/queryValue/:queryKey",
            { params: CustomType<{ queryKey: string }>(), req: CustomType<WireQueryValueRequest>(), res: CustomType<unknown>() },
            async (req, res) => {
                const wire = await req.jsonTyped() as WireQueryValueRequest;
                const queryName = resolveQueryName(wire.queryKey);
                await QueryLogic.assertQueryAllowedHook?.(queryName, false);
                await warmTokens(queryName, [...filterTokenStrings(wire.filters ?? []), wire.valueToken]);
                const token = (s: string): QueryToken => QueryLogic.getToken(queryName, s, SubTokensOptionsAll);
                const filters = (wire.filters ?? []).map(f => parseFilter(token, f));

                if (wire.valueToken == undefined || wire.valueToken === "Count") {
                // Count = execute with the filters and no display columns, then size the result. (A true
                // SQL COUNT(*) would avoid materialising rows; fine for the small reference-count queries.)
                const request = new QueryRequest(queryName, filters, [], [], new Pagination.All(), false);
                const rt = await QueryLogic.queries.executeQueryAsync(request, req.cancellation);
                res.jsonTyped(rt.rows.length);
                    return;
                }

                const valueToken = token(wire.valueToken);
                if (valueToken instanceof AggregateToken)
                    throw new Error(`queryValue with the aggregate '${wire.valueToken}' is not supported yet.`);

                const request = new QueryRequest(queryName, filters, [], [new Column(valueToken)], new Pagination.All(), false);
                const rt = await QueryLogic.queries.executeQueryAsync(request, req.cancellation);
                const column = rt.columns.find(c => c.token.fullKey() === valueToken.fullKey())!;
                const values = rt.rows.map(row => liteify(column.values[row.index]));

                if (wire.multipleValues) {
                    res.jsonTyped(values);
                    return;
                }

                if (values.length > 1)
                    throw new Error(`queryValue '${wire.valueToken}' found ${values.length} rows, expected at most one.`);
                res.jsonTyped(values[0] ?? null);
            });
    }
}

// ---- wire → engine ---------------------------------------------------------------------------

// A query key off the wire → the registered QueryName. The registry is the query CONTAINER, so a key
// nothing registered is refused here rather than a few frames later: `resolveCleanType` used to be the
// fallback, and it answers ANY reflected type — so `/find/AddressEmbedded` resolved happily and then
// died inside getCore with a message about withQuery.
async function queryLites(wire: WireQueryEntitiesRequest, cancellation: AbortSignal | undefined): Promise<Lite<Entity>[]> {
    const queryName = resolveQueryName(wire.queryKey);
    await QueryLogic.assertQueryAllowedHook?.(queryName, false);
    await warmTokens(queryName, [...filterTokenStrings(wire.filters ?? []), ...(wire.orders ?? []).map(o => o.token)]);
    const token = (s: string): QueryToken => QueryLogic.getToken(queryName, s, SubTokensOptionsAll);
    const request = new QueryRequest(queryName,
        (wire.filters ?? []).map(f => parseFilter(token, f)),
        (wire.orders ?? []).map(o => new Order(token(o.token), o.orderType as OrderTypeKeys)),
        [],
        wire.count != null ? new Pagination.Firsts(wire.count) : new Pagination.All(),
        false);
    const rt = await QueryLogic.queries.executeQueryAsync(request, cancellation);
    if (!rt.hasEntities)
        throw new Error(`Query '${wire.queryKey}' has no Entity column`);
    return rt.rows.map(r => r.entity as Lite<Entity>);
}

function resolveQueryName(queryKey: string): QueryName {
    const qn = QueryLogic.tryToQueryName(queryKey);
    if (qn == undefined)
        throw new Error(`Query '${queryKey}' not found`);
    return qn;
}

/** The wire → engine translation, Signum's `QueryRequestTS.ToQueryRequest`: exported because every module
 *  that takes a query request over HTTP needs it (Signum.Excel's controller is the first). */
export function parseQueryRequest(wire: WireQueryRequest): QueryRequest {
    const queryName = resolveQueryName(wire.queryKey);
    const opt = SubTokensOptionsAll;
    const token = (s: string): QueryToken => QueryLogic.getToken(queryName, s, opt);

    const columns = (wire.columns ?? []).map(c => new Column(token(c.token), c.displayName));
    const orders = (wire.orders ?? []).map(o => new Order(assertNotCollection(token(o.token), "order by"), o.orderType as OrderTypeKeys));
    const filters = (wire.filters ?? []).map(f => parseFilter(token, f));
    const pagination = parsePagination(wire.pagination);

    return new QueryRequest(queryName, filters, orders, columns, pagination, wire.groupResults ?? false,
        parseSystemTime(wire.systemTime));
}

/**
 * The engine's QueryRequest → its WIRE form (Signum's `QueryRequestTS.FromQueryRequest`) — the inverse of
 * {@link parseQueryRequest}, for the one caller that has to WRITE a request rather than read one: a
 * dashboard's cached-query snapshot stores the request beside its result table, so the browser can tell
 * what the snapshot answers before evaluating anything against it.
 *
 * Every token becomes its `fullKey()`, which is the only form the wire contract has, and the SystemTime is
 * dropped: a snapshot of history would answer a question nobody can ask again (the request that produced
 * it is fixed, so re-reading it "as of" some other time is meaningless), and the regeneration refuses one.
 */
export function toWireQueryRequest(request: QueryRequest): WireQueryRequest {
    return {
        queryKey: getKey(request.queryName),
        groupResults: request.groupResults,
        columns: request.columns.map(c => ({ token: c.token.fullKey(), displayName: c.displayName ?? c.token.niceName() })),
        orders: request.orders.map(o => ({ token: o.token.fullKey(), orderType: o.orderType })),
        filters: request.filters.map(toWireFilter),
        pagination: toWirePagination(request.pagination),
    };
}

function toWireFilter(filter: Filter): FilterRequest {
    if (filter instanceof FilterGroup)
        return {
            groupOperation: filter.groupOperation,
            token: filter.token?.fullKey(),
            filters: filter.filters.map(toWireFilter),
        };

    const condition = filter as FilterCondition;
    return {
        token: condition.token.fullKey(),
        operation: condition.operation,
        // The CLIENT's form, not the engine's — see serializeFilterValue.
        value: serializeFilterValue(condition.token, condition.operation, condition.value),
    };
}

/**
 * The INVERSE of {@link deserializeFilterValue}: a parsed filter value back into the form a CLIENT sends.
 *
 * Only one thing genuinely needs inverting, and it is the one thing a generic serializer cannot do: an ENUM
 * crosses a name↔ordinal boundary here. `deserializeFilterValue` says it — "the wire carries the enum member
 * NAME; the column stores its ordinal value" — so a filter serialised back with the ordinal produces a
 * request that is NOT the request a client would send for the same query, and anything comparing the two
 * disagrees. Decimals and Temporals need no branch: the entity Serializer already writes those in the
 * client's own form.
 *
 * This matters wherever a server-built request must be comparable with a client-built one. Today that is the
 * cached-query snapshot (@altea/altea-dashboard): its stored request is matched filter by filter against the
 * live request of each dashboard part, and an ordinal there made every cached part fall over with "Cached
 * filter not found in request: state EqualTo 1 — the request has state EqualTo Ordered".
 */
export function serializeFilterValue(token: QueryToken, operation: FilterOperationKeys, value: unknown): unknown {
    if (operation === FilterOperationKeys.IsIn || operation === FilterOperationKeys.IsNotIn)
        return Array.isArray(value) ? value.map(v => serializeSingle(token, v)) : value;
    return serializeSingle(token, value);
}

function serializeSingle(token: QueryToken, value: unknown): unknown {
    if (value == null || token.filterType !== "Enum")
        return value;

    // ordinal → member name. `Enum.toName` is the one direction that knows the enum object.
    const e = token.type.getEnum() as Record<string, string | number> | undefined;
    return e == null ? value : Enum.toName(e, value as never) ?? value;
}

function toWirePagination(pagination: Pagination): WirePagination {
    return {
        mode: pagination.getMode(),
        elementsPerPage: pagination.getElementsPerPage(),
        currentPage: pagination instanceof Pagination.Paginate ? pagination.currentPage : undefined,
    };
}

/**
 * The wire SystemTime DTO → the engine's scope object (Signum's `SystemTimeRequestTS.ToSystemTime`).
 *
 * The two interval bounds arrive as ISO strings; altea materialises period bounds as tz-naive
 * PlainDateTime (see server/systemTime on SystemTimeBound), so an offset-bearing stamp is read as an
 * Instant and anything else as a PlainDateTime. The TIME SERIES modes are not ported (altea has no
 * time-series query path), so they are rejected rather than silently answering with the present.
 */
export function parseSystemTime(wire: WireSystemTime | undefined): SystemTime | undefined {
    if (wire == undefined)
        return undefined;

    const join = (wire.joinMode ?? "FirstCompatible") as SystemTimeJoinModeKeys;

    switch (wire.mode) {
        case "AsOf":
            return new SystemTime.AsOf(parseBound(wire.startDate, "startDate"));
        case "Between":
            return new SystemTime.Between(parseBound(wire.startDate, "startDate"), parseBound(wire.endDate, "endDate"), join);
        case "ContainedIn":
            return new SystemTime.ContainedIn(parseBound(wire.startDate, "startDate"), parseBound(wire.endDate, "endDate"), join);
        case "All":
            return new SystemTime.All(join);
        default:
            throw new Error(`SystemTime mode '${String(wire.mode)}' is not supported`);
    }
}

function parseBound(value: string | undefined, name: string): Temporal.PlainDateTime | Temporal.Instant {
    if (value == undefined || value === "")
        throw new Error(`SystemTime.${name} is required for this mode`);
    return /[Zz]$|[+-]dd:?dd$/.test(value) ? Temporal.Instant.from(value) : Temporal.PlainDateTime.from(value);
}

/**
 * Load what a request's tokens need ASYNCHRONOUSLY — the keys of an expression with a parameter, read from a
 * cache (`[KeyFigure].[Budget]`) — so the synchronous parse that follows finds them: once its promise has
 * settled, the synchronous listing sees the keys. A token that does not resolve is left for that parse to
 * report.
 */
async function warmTokens(queryName: QueryName, tokenStrings: readonly (string | null | undefined)[]): Promise<void> {
    for (const s of new Set(tokenStrings)) {
        if (s == null || s === "")
            continue;
        try { await QueryLogic.getTokenAsync(queryName, s, SubTokensOptionsAll); }
        catch { /* the synchronous parse reports it */ }
    }
}

function filterTokenStrings(filters: readonly FilterRequest[]): string[] {
    return filters.flatMap(f => "filters" in f
        ? [...(f.token != undefined ? [f.token] : []), ...filterTokenStrings(f.filters)]
        : [f.token]);
}

function requestTokenStrings(wire: WireQueryRequest): string[] {
    return [
        ...(wire.columns ?? []).map(c => c.token),
        ...(wire.orders ?? []).map(o => o.token),
        ...filterTokenStrings(wire.filters ?? []),
    ];
}

/**
 * A collection token itself (`Details`, not `Details.Count` or `Details.Any.Quantity`) can be SHOWN — a cell
 * listing the rows — but not ordered or filtered by: there is no single value to compare. Without this the
 * request reached the SQL builder and came back as a syntax error from the database.
 */
function assertNotCollection(t: QueryToken, use: "order by" | "filter by"): QueryToken {
    if (t.type.array)
        throw new Error(`Cannot ${use} '${t.fullKey()}': it is a collection. Use ${t.fullKey()}.Count, `
            + (use === "filter by" ? `${t.fullKey()}.Any.… / .All.…` : `${t.fullKey()}.Element.…`) + " instead.");
    return t;
}

function parseFilter(token: (s: string) => QueryToken, f: FilterRequest): Filter {
    if ("filters" in f) // FilterGroupRequest
        return new FilterGroup(
            f.groupOperation as FilterGroupOperationKeys,
            f.token != undefined ? token(f.token) : undefined,
            f.filters.map(sub => parseFilter(token, sub)));
    const t = assertNotCollection(token(f.token), "filter by");
    const op = f.operation as FilterOperationKeys;
    return new FilterCondition(t, op, deserializeFilterValue(t, op, f.value));
}

// Signum's FilterValueConverter: deserialize a wire filter value against the token's type. IsIn /
// IsNotIn carry an ARRAY of that type. Lites/entities/embeddeds already arrive decoded (the request
// body went through the entity Serializer); enums (member-name string), dates and primitives don't.
export function deserializeFilterValue(token: QueryToken, operation: FilterOperationKeys, raw: unknown): unknown {
    if (operation === FilterOperationKeys.IsIn || operation === FilterOperationKeys.IsNotIn)
        return Array.isArray(raw) ? raw.map(v => deserializeSingle(token, v)) : raw;
    // Between / BetweenNoEnd carry the two ENDS of a range, and each is converted on its own — the array
    // itself is not a value of the token's type, so handing it to deserializeSingle left both ends as the
    // raw wire strings and a date range then compared a string against a Temporal column.
    if (operation === FilterOperationKeys.Between || operation === FilterOperationKeys.BetweenNoEnd)
        return Array.isArray(raw) ? raw.map(v => deserializeSingle(token, v)) : raw;
    return deserializeSingle(token, raw);
}

/** .NET's FormatException, which Signum's FilterValueConverter.Parse throws for an unparsable value. */
class FormatException extends Error {
    constructor(message: string) {
        super(message);
        this.name = "FormatException";
    }
}

function deserializeSingle(token: QueryToken, raw: unknown): unknown {
    if (raw == null) return raw;
    switch (token.filterType) {
        case "Integer": return typeof raw === "number" ? raw : Number(raw);
        // A decimal filter value round-trips as a STRING (the client's DecimalSerializer); rebuild the
        // exact Decimal so the SQL parameter keeps full precision (normalizeScalar stringifies it back).
        case "Decimal": return raw instanceof Decimal ? raw : new Decimal(raw as Decimal.Value);
        case "Boolean": return typeof raw === "boolean" ? raw : raw === "true";
        case "Enum": {
            // The wire carries the enum member NAME; the column stores its ordinal value.
            const e = token.type.getEnum() as Record<string, unknown> | undefined;
            if (e == null || typeof raw !== "string")
                return raw;
            if (raw in e)
                return e[raw];
            // Signum's FilterValueConverter rejects an unknown member before any SQL, with its message as it
            // prints it (the stray `$`s are its `'${expression}'` inside an interpolated string).
            throw new FormatException(`Impossible to parse expression '$${raw}' to $${token.type.getTypeName()}`);
        }
        case "DateTime":
        case "Time": return coerceTemporal(token, raw);
        case "String":
        case "Guid": return String(raw);
        // A Vector column's only operation is SmartSearch, and its value is PROSE (Signum's
        // `FilterCondition.GetValueType` answers `string` for it) — the embedding is produced on this
        // side, by the SmartSearchLogic seam, just before the query is built. Nothing to convert.
        case "Vector": return raw;
        default: return raw; // Lite / Embedded / Model — already decoded by the Serializer
    }
}

// ISO string → the token's Temporal type (the column materialises as a Temporal, so the filter
// constant must be one too), keyed by the token's typeName.
function coerceTemporal(token: QueryToken, raw: unknown): unknown {
    if (typeof raw !== "string") return raw;
    switch (token.type.typeName) {
        case "PlainDate": return Temporal.PlainDate.from(raw);
        case "PlainDateTime": return Temporal.PlainDateTime.from(raw);
        case "PlainTime": return Temporal.PlainTime.from(raw);
        default: return raw;
    }
}

function parsePagination(p: WirePagination | undefined): Pagination {
    switch (p?.mode) {
        case "Firsts": return new Pagination.Firsts(p.elementsPerPage ?? 20);
        case "Paginate": return new Pagination.Paginate(p.elementsPerPage ?? 20, p.currentPage ?? 1);
        default: return new Pagination.All();
    }
}

// ---- engine → wire ---------------------------------------------------------------------------

// The row entity as a Lite (the wire contract): a materialised full entity → its lite, otherwise
// passed through (already a lite, or undefined).
function liteify(value: unknown): WireResultTable["rows"][number]["entity"] {
    return value instanceof Entity
        ? value.toLite() as WireResultTable["rows"][number]["entity"]
        : value as WireResultTable["rows"][number]["entity"];
}

export function toWireResultTable(rt: ResultTable, wire: WireQueryRequest): WireResultTable {
    return {
        columns: rt.columns.map(c => c.token.fullKey()),
        uniqueValues: {},
        // The row's entity (a Lite) and each display column's value at the row index. Lites / entities
        // / Temporal dates are encoded by the Serializer when res.jsonTyped stringifies this object.
        rows: rt.rows.map(row => ({
            // The wire contract is a Lite for the row entity; altea's root ("") token materialises the
            // full entity, so lite-ify it here (Signum's Entity column is a lite).
            entity: liteify(rt.entityColumn?.values[row.index]),
            columns: rt.columns.map(c => c.values[row.index]),
        })),
        pagination: wire.pagination,
        // The paged total (Signum's ResultTable.TotalElements): the client needs it to compute
        // totalPages / the "N of M results" label. Without it totalPages is NaN and the pagination
        // renders bogus extra pages that all return an empty page.
        totalElements: rt.totalElements,
    };
}
