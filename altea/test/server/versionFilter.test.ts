import { test, describe } from "vitest";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import { versionFilter, VersionFilter } from "@altea/altea/server/filters/versionFilter";
import { defaultFilters } from "@altea/altea/server/webApi";

function ctx(): { ctx: { req: Request; res: Response; meta: { verb: string; path: string } }; headers: Record<string, string> } {
    const headers: Record<string, string> = {};
    const res = { headersSent: false, setHeader: (name: string, value: string) => { headers[name] = value; } };
    return { ctx: { req: {} as Request, res: res as unknown as Response, meta: { verb: "get", path: "/api/x" } }, headers };
}

describe("versionFilter", () => {
    test("is a default filter", () => {
        assert.ok(defaultFilters.includes(versionFilter));
    });

    test("stamps X-App-Version and X-App-BuildTime", async () => {
        VersionFilter.version = "1.2.3";
        VersionFilter.buildTimeUtc = "2026-01-02T03:04:05.000Z";
        const { ctx: c, headers } = ctx();
        let ran = false;
        await versionFilter(c, async () => { ran = true; });
        assert.equal(ran, true);
        assert.deepEqual(headers, { "X-App-Version": "1.2.3", "X-App-BuildTime": "2026-01-02T03:04:05.000Z" });
    });

    test("defaults the version to the build time", () => {
        VersionFilter.version = undefined;
        VersionFilter.buildTimeUtc = undefined;
        const current = VersionFilter.current();
        assert.ok(!Number.isNaN(Date.parse(current.buildTimeUtc)));
        assert.equal(current.version, current.buildTimeUtc);
    });
});
