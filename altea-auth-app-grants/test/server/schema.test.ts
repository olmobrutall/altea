import { describe, test } from "vitest";
import assert from "node:assert/strict";
import "@altea/altea/server/context.node";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { Connector } from "@altea/altea/server/connection/connector";
import { PostgresConnector } from "@altea/altea/server/connection/postgresConnector";
import { OperationLogic } from "@altea/altea/server/operationLogic";
import { createTablesScript } from "@altea/altea/server/sync/schemaGenerator";
import { MixinDeclarations } from "@altea/altea/data/mixinDeclarations";
import { OperationLogEntity } from "@altea/altea/data/operationLog";
import { AuthLogic } from "@altea/altea-auth/server/AuthLogic";
import { AppEntity, GrantEntity, GrantMixin, UsedAuthorizationCodeEntity } from "@altea/altea-auth-app-grants/data/AppGrants";
import { AppGrantsLogic, GrantInfo } from "@altea/altea-auth-app-grants/server/AppGrantsLogic";

// The module registered on a real schema, without a database: the includes, state machines, caches and the
// GrantMixin hook are accepted, and the generated tables are the ones expected.

class TestGrantInfo extends GrantInfo {
    constructor(grant: GrantEntity) { super(grant); }
    get role(): null { return null; }
}

describe("AppGrants schema", () => {
    MixinDeclarations.register(OperationLogEntity, GrantMixin);

    const sb = new SchemaBuilder();
    sb.settings.isPostgres = true;
    AuthLogic.start(sb);
    AppGrantsLogic.start(sb, g => new TestGrantInfo(g));
    OperationLogic.start(sb);
    sb.complete();

    test("the entities and their rows have tables", () => {
        for (const type of [AppEntity, GrantEntity, UsedAuthorizationCodeEntity])
            assert.ok(sb.schema.tables.has(type), type.name);

        Connector.default = new PostgresConnector(sb.schema, "postgres://nobody@localhost:1/none");
        const sql = createTablesScript(sb.schema)!.plainSql();
        assert.match(sql, /auth\.app__client_secret\(/);
        assert.match(sql, /auth\.app__redirect_url\(/);
        assert.match(sql, /auth\."?grant"?\(/);
        assert.match(sql, /grant_id int4 NULL/);
    });

    test("an entity declaring GrantMixin gets the hook that records the Grant", () => {
        assert.ok(sb.schema.entityEvents(OperationLogEntity).preSaving.length > 0);
    });
});
