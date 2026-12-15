import { test, describe } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/data/globals";
import "@altea/altea/server/context.node";
import "@altea/altea/data/dynamicQuery/tokens/factories"; // registers the sub-token factories
import { SubTokensOptionsAll } from "@altea/altea/data/dynamicQuery/tokens/queryToken";
import { RootToken } from "@altea/altea/data/dynamicQuery/tokens/rootToken";
import { requestedSubTokensToJson, queryTokenToJson } from "@altea/altea/server/dynamicQuery/queryTokensJson";
import type { QueryTokenJson } from "@altea/altea/data/dynamicQuery/queryTokensWire";
import { AlbumEntity } from "../../data/music";

// /api/query/queryTokens: a query's tokens DESCRIBED for a client that cannot build them (altea-cli).
// Built offline from a RootToken over the music model.

const opts = { options: SubTokensOptionsAll, autoExpand: true };

function find(tokens: readonly QueryTokenJson[] | undefined, key: string): QueryTokenJson | undefined {
    return tokens?.find(t => t.key === key);
}

describe("queryTokensJson", () => {
    const root = new RootToken(AlbumEntity);
    const tokens = requestedSubTokensToJson(root, opts);

    test("a member token carries its type, filter type and where it may be used", () => {
        const name = find(tokens, "Name")!;
        assert.equal(name.fullKey, "Name");
        assert.equal(name.type.name, "String");
        assert.equal(name.filterType, "String");
        assert.deepEqual(name.usableIn, ["filter", "column", "order"]);
    });

    test("a part collection auto-expands: Count and Element are nested, Element is expanded", () => {
        const songs = find(tokens, "Songs")!;
        assert.equal(songs.autoExpand, true);
        assert.deepEqual(songs.usableIn, ["column"], "a collection itself can be shown, not filtered or ordered by");
        const count = find(songs.subTokens, "Count")!;
        assert.equal(count.tokenKind, "Count");
        const element = find(songs.subTokens, "Element")!;
        assert.equal(element.autoExpand, true);
        assert.ok(find(element.subTokens, "Name") != null, "the part row's own members come in the same answer");
    });

    test("Any / All / Element2 … are not entries; Element names them in alsoAccepts", () => {
        const songs = find(tokens, "Songs")!;
        assert.equal(find(songs.subTokens, "Any"), undefined);
        assert.equal(find(songs.subTokens, "Element2"), undefined);
        const also = find(songs.subTokens, "Element")!.alsoAccepts ?? [];
        for (const key of ["Any", "All", "NotAny", "NotAll", "Element2", "Element3"])
            assert.ok(also.includes(key), `alsoAccepts has ${key}`);
    });

    test("a token under Any is filter-only", () => {
        const any = root.subToken("Songs", SubTokensOptionsAll)!.subToken("Any", SubTokensOptionsAll)!;
        const name = any.subToken("Name", SubTokensOptionsAll)!;
        assert.deepEqual(queryTokenToJson(name, opts).usableIn, ["filter"]);
    });

    test("a mono-typed entity reference does not auto-expand", () => {
        const label = find(tokens, "Label")!;
        assert.equal(label.autoExpand, undefined);
        assert.equal(label.subTokens, undefined);
    });
});
