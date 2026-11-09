import { test, describe } from "vitest";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Response } from "express";
import "@altea/altea/data/globals";
import "@altea/altea/server/context.node";
import { createWebServer, Primitive, type WebBuilder, type WebBuilderOptions } from "@altea/altea/server/webApi";

// The request body limit (Kestrel's MaxRequestBodySize), over a real socket.

async function serve(options?: WebBuilderOptions, configure?: (ws: WebBuilder) => void) {
    const ws = createWebServer(options);
    configure?.(ws);
    ws.post("/api/echo", { req: Primitive("string"), allowAnonymous: true }, (async (req: { body: string }, res: Response) => {
        res.status(200).send(String(req.body.length));
    }) as never);
    const server = await new Promise<Server>(resolve => {
        const s = ws.app.listen(0, () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const post = (size: number) => fetch(`http://127.0.0.1:${port}/api/echo`, { method: "POST", body: "x".repeat(size), headers: { "content-type": "text/plain" } });
    return { post, close: () => new Promise<void>(r => server.close(() => r())) };
}

describe("maxRequestBodySize", () => {
    test("defaults to 16mb", async () => {
        const { post, close } = await serve();
        try {
            const response = await post(1024 * 1024);
            assert.equal(response.status, 200);
            assert.equal(await response.text(), String(1024 * 1024));
        } finally {
            await close();
        }
    });

    test("an option set at start-up refuses a larger body with 413", async () => {
        const { post, close } = await serve({ maxRequestBodySize: 100 });
        try {
            assert.equal((await post(100)).status, 200);
            assert.equal((await post(101)).status, 413);
        } finally {
            await close();
        }
    });

    test("is read per request, so assigning it after routes are registered applies", async () => {
        let builder!: WebBuilder;
        const { post, close } = await serve(undefined, ws => { builder = ws; });
        try {
            builder.maxRequestBodySize = "1kb";
            assert.equal((await post(2048)).status, 413);
            builder.maxRequestBodySize = null;
            assert.equal((await post(2048)).status, 200);
        } finally {
            await close();
        }
    });
});
