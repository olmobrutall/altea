import type { Request, Response, NextFunction } from "express";
import type { WebBuilder } from "../webApi";
import { ExceptionLogic } from "../exceptionLogic";
import type { ExceptionEntity, HttpError } from "../../data/exception";
import { IntegrityCheckException } from "../../data/validation";
import { EntityNotFoundException, UnauthorizedAccessException, AuthenticationException } from "../exceptions";
import { UserHolder } from "../userHolder";
import { isCanceled } from "../cancellation";
import { PermissionLogic } from "../permissionLogic";
import { BasicPermission } from "../../data/permissionSymbol";

// Port of Signum's SignumExceptionFilterAttribute + HttpError (old/Framework/Signum/API/Filters/
// SignumExceptionFilterAttribute.cs), as Express error-handling middleware. Signum's attribute runs
// as an IAsyncResourceFilter around every action; altea has no MVC filter pipeline, so this is the
// terminal Express error handler (registered AFTER the routes, replacing the old ad-hoc
// `useDefaultErrorHandler` that emitted a bare `{ error }`).
//
// On any unhandled error it: (1) logs an ExceptionEntity (ExceptionLogic.logException, enriched with
// request context), then (2) writes an `HttpError` JSON (data/exception), which the client's
// Services.ThrowErrorFilter parses into a `ServiceError`. `exceptionId` is the saved row's id,
// so the ErrorModal can surface (and, once wired, link to) the persisted exception.

// Signum's HttpError.IncludeErrorDetails / SignumExceptionFilterAttribute.ShouldLogException — kept as
// mutable hooks so a host can suppress stack traces in production or skip logging for some errors.
// A LOGGED-IN user is required first (Signum's `UserEntity.Current != null && …IsAuthorized()`):
// PermissionLogic.isAuthorized answers `true` with no current role (auth off / anonymous), so an
// error on an anonymous endpoint (login, reset password) would otherwise ship its stack trace.
export let includeErrorDetails: (e: unknown) => boolean | Promise<boolean> =
    () => UserHolder.current() != null && PermissionLogic.isAuthorized(BasicPermission.ViewErrorDetails).catch(() => false);
export let shouldLogException: (e: unknown) => boolean =
    e => !(e instanceof Error && (e.name === "AbortError" || e.name === "OperationCanceledException"));
// Signum's ExpectsJsonResult. Every ajax call names application/json; a GET that does not is the browser
// opening a URL itself (a file download), which gets the error as plain text instead.
export let expectsJsonResult: (req: Request) => boolean =
    req => req.method !== "GET" || (req.get("accept")?.includes("application/json") ?? false);

// A path a module serves as an OAuth protected resource (RFC 6750): an AuthenticationException there — an
// expired or revoked token, failing in the authenticator before routing — answers 401 with the module's
// `WWW-Authenticate` challenge rather than the 403 below, so the client logs in again instead of giving up.
const bearerChallenges: { path: string; challenge: (req: Request) => string }[] = [];

export function registerBearerChallenge(path: string, challenge: (req: Request) => string): void {
    bearerChallenges.push({ path, challenge });
}

function bearerChallengeFor(error: unknown, req: Request): string | undefined {
    if (!(error instanceof AuthenticationException))
        return undefined;
    const entry = bearerChallenges.find(c => req.path === c.path || req.path.startsWith(c.path + "/"));
    return entry?.challenge(req);
}

// Signum's GetStatus(Type): map well-known exception kinds to HTTP status codes; everything else 500.
// Matched with `instanceof` against the real framework exception classes (server/exceptions.ts +
// data/validation.ts), not by string name.
function getStatus(error: unknown): number {
    if (error instanceof UnauthorizedAccessException || error instanceof AuthenticationException)
        return 403; // Unauthorized would trigger the login dialog in mixed mode
    if (error instanceof EntityNotFoundException)
        return 404;
    if (error instanceof IntegrityCheckException)
        return 400;
    return 500;
}

// Signum's `new HttpError(e, includeErrorDetails, includeId)`: message + type + (optionally) id, and
// when details are included the stack trace + a recursive InnerException from `.cause`.
function toHttpError(error: unknown, exceptionId: string | null, includeDetails: boolean): HttpError {
    const err = error instanceof Error ? error : undefined;
    const httpError: HttpError = {
        exceptionType: err ? (err.constructor?.name ?? err.name) : "Error",
        exceptionMessage: err ? err.message : String(error),
        stackTrace: null,
        exceptionId,
        innerException: null,
    };
    if (includeDetails) {
        httpError.stackTrace = err?.stack ?? null;
        const cause = (err as { cause?: unknown } | undefined)?.cause;
        httpError.innerException = cause != null ? toHttpError(cause, null, includeDetails) : null;
    }
    return httpError;
}

// Register the terminal JSON error handler on the Express app (Signum's SignumServer wiring).
export function useExceptionFilter(ws: WebBuilder): void {
    ws.app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
        // A cancelled read has no one left to answer: the socket the client abandoned is gone, so writing
        // a 500 to it would be a body nobody reads and a log row nobody wants (shouldLogException already
        // excludes the error by name). Close the response and stop.
        if (isCanceled(err)) {
            res.end();
            return;
        }
        // If the response already started streaming, defer to Express's default handler.
        if (res.headersSent) {
            next(err);
            return;
        }
        handle(err, req, res).catch(e => {
            console.error("exceptionFilter: error handler itself failed:", e);
            if (!res.headersSent)
                res.status(500).type("application/json").send(JSON.stringify(
                    toHttpError(err, null, false)));
        });
    });
}

async function handle(error: unknown, req: Request, res: Response): Promise<void> {
    // A failed integrity check is not an "error" to surface as a crash modal: emit the flat ModelState
    // (no `exceptionType`) so the client's ThrowErrorFilter builds a ValidationError → field errors +
    // summary. Same body shape as res.modelState, so the operation-save path and /api/save agree.
    if (error instanceof IntegrityCheckException) {
        res.status(400).type("application/json").send(JSON.stringify(error.modelState));
        return;
    }

    const httpError = await logAndBuildHttpError(error, req);

    const challenge = bearerChallengeFor(error, req);
    if (challenge != undefined)
        res.setHeader("WWW-Authenticate", challenge);
    res.status(challenge != undefined ? 401 : getStatus(error));

    if (expectsJsonResult(req)) {
        // Plain JSON (not the entity Serializer): the client parses the body with JSON.parse.
        res.type("application/json").send(JSON.stringify(httpError));
        return;
    }

    res.removeHeader("Content-Disposition");
    res.removeHeader("Cache-Control");
    res.type("text/plain; charset=utf-8").send(httpErrorToPlainText(httpError));
}

/** Signum's HttpError.ToPlainText: the error and its inner errors, for a response the browser shows as is. */
export function httpErrorToPlainText(httpError: HttpError): string {
    const lines: string[] = [];
    for (let error: HttpError | null = httpError; error != null; error = error.innerException) {
        if (error !== httpError)
            lines.push("", "--- Inner Exception ---");

        lines.push(`${error.exceptionType}: ${error.exceptionMessage}`);

        if (error.exceptionId != null)
            lines.push(`ExceptionId: ${error.exceptionId}`);

        if (error.stackTrace != null)
            lines.push(error.stackTrace);
    }
    return lines.join("\n") + "\n";
}

/**
 * Log the exception and build the very `HttpError` this filter would have written — for a route that can
 * no longer use the filter because it has already COMMITTED its response.
 *
 * Signum has no counterpart, and needs none: its streaming actions return an `IAsyncEnumerable` whose
 * first exception is raised before ASP.NET has begun the response, so its own exception filter still owns
 * the status code and the body and the client sees an ordinary failed call. An altea route writes as it
 * goes, and once the first line is out both are spent — so the failure has to travel IN-BAND, as one more
 * line the client turns back into an error (@altea/altea-office-template's excel import does exactly
 * that). Same log row, same shape, same `exceptionId`: only the transport differs.
 */
export async function logAndBuildHttpError(error: unknown, req?: Request): Promise<HttpError> {
    let exceptionId: string | null = null;
    if (shouldLogException(error)) {
        const exLog = await ExceptionLogic.logException(error, e => { if (req != null) fillContext(e, req); });
        exceptionId = exLog.id != null ? String(exLog.id) : null;
    }

    return toHttpError(error, exceptionId, await includeErrorDetails(error));
}

// Signum's SignumExceptionFilterAttribute.LogException `completeContext`: fill the request-derived
// fields, each guarded + length-capped (Signum's `Try(size, …)`).
function fillContext(e: ExceptionEntity, req: Request): void {
    e.user = UserHolder.currentUserLite();
    e.actionName = tryStr(100, () => req.method);
    e.controllerName = tryStr(100, () => controllerName(req));
    e.userAgent = tryStr(300, () => header(req, "user-agent"));
    e.requestUrl = tryStr(undefined, () => fullUrl(req));
    e.urlReferer = tryStr(undefined, () => header(req, "referer"));
    e.userHostAddress = tryStr(100, () => req.ip ?? null);
    // queryString / form are BigStringEmbedded (non-null; write into `.text`).
    e.queryString.text = tryStr(undefined, () => {
        const q = req.originalUrl.indexOf("?");
        return q >= 0 ? req.originalUrl.slice(q) : "";
    });
    e.form.text = tryStr(undefined, () => typeof req.body === "string" ? req.body
        : req.body != null ? JSON.stringify(req.body) : "");

    for (const apply of applyMixins) {
        try { apply(e, req); } catch { /* an exception log must not fail while logging an exception */ }
    }
}

/** The request-derived fields of a client-reported error: the request is the report's POST, so its URL is
 *  the page the client sent (or the referer), not the API route. */
export function fillClientErrorContext(e: ExceptionEntity, req: Request): void {
    e.userAgent = tryStr(300, () => header(req, "user-agent"));
    e.userHostAddress = tryStr(100, () => req.ip ?? null);
    e.urlReferer = tryStr(undefined, () => header(req, "referer"));
    e.requestUrl ??= e.urlReferer;

    for (const apply of applyMixins) {
        try { apply(e, req); } catch { /* an exception log must not fail while logging an exception */ }
    }
}

/**
 * Signum's `SignumExceptionFilterAttribute.ApplyMixins` — stamp a module's own mixin fields onto the
 * exception row being logged, with the request still in hand. Its only implementor is
 * @altea/altea-isolation, which records which isolation the failing request was running in (the ambient
 * scope may already have been torn down, so it falls back to what the middleware stashed on the request).
 *
 * Runs last, after the request-derived fields, and a throwing handler is swallowed: this code path is
 * already handling a failure.
 */
export const applyMixins: ((e: ExceptionEntity, req: Request) => void)[] = [];

function controllerName(req: Request): string {
    // No MVC controller concept — approximate with the matched route (or the path's first segment).
    const path = (req.route?.path as string | undefined) ?? req.path;
    return path;
}

function fullUrl(req: Request): string {
    return `${req.protocol}://${req.get("host") ?? ""}${req.originalUrl}`;
}

function header(req: Request, name: string): string | null {
    const v = req.headers[name];
    return Array.isArray(v) ? v.join(", ") : (v ?? null);
}

// Signum's `Try(size, getValue)`: run the getter, truncate to `size` (undefined → unbounded), and on
// any error fall back to the error's own text (also truncated) instead of throwing.
function tryStr(size: number | undefined, getValue: () => string | null): string | null {
    try {
        return truncate(getValue(), size);
    } catch (e) {
        return truncate(e instanceof Error ? `${e.name}:${e.message}` : String(e), size);
    }
}

function truncate(value: string | null, size: number | undefined): string | null {
    if (value == null)
        return null;
    return size != null && value.length > size ? value.slice(0, size) : value;
}
