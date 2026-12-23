import { statSync } from "node:fs";
import type { RequestFilter } from "./requestFilter";

/**
 * Stamps every API response with the server's version — Signum's `VersionFilterAttribute`. The client's
 * `VersionFilter` (client/Services) compares it with the first one it saw, and `VersionChangedAlert` asks
 * the user to reload once a newer build answers.
 */
export namespace VersionFilter {
    /** `X-App-Version`. Signum's is the entry assembly's version; default here is the build time, so every deployment counts. */
    export let version: string | undefined;
    /** `X-App-BuildTime`, ISO 8601 UTC. Default: the last write of the entry script (Signum: the entry assembly's build time). */
    export let buildTimeUtc: string | undefined;

    /**
     * Signum's `<AssemblyVersion>1.0.0.*</AssemblyVersion>`: the app's own version plus a build number, so
     * the version reads as one ("0.0.1.20327") and still differs on every deployment — which is what the
     * client's "a new version has been deployed" check compares. The build number is .NET's: the seconds
     * since midnight (UTC) of the build time, halved.
     */
    export function usePackageVersion(packageVersion: string): void {
        buildTimeUtc ??= entryBuildTime();
        const t = new Date(buildTimeUtc);
        const revision = Math.floor((t.getUTCHours() * 3600 + t.getUTCMinutes() * 60 + t.getUTCSeconds()) / 2);
        version = `${packageVersion}.${revision}`;
    }

    export function current(): { version: string; buildTimeUtc: string } {
        buildTimeUtc ??= entryBuildTime();
        version ??= buildTimeUtc;
        return { version, buildTimeUtc };
    }
}

function entryBuildTime(): string {
    const entry = process.argv[1];
    try {
        if (entry)
            return statSync(entry).mtime.toISOString();
    } catch {
        // an entry that is not a file (a REPL, `node -e`) has no build time
    }
    return new Date().toISOString();
}

export const versionFilter: RequestFilter = async (ctx, next) => {
    if (!ctx.res.headersSent) {
        const { version, buildTimeUtc } = VersionFilter.current();
        ctx.res.setHeader("X-App-Version", version);
        ctx.res.setHeader("X-App-BuildTime", buildTimeUtc);
    }
    await next();
};
