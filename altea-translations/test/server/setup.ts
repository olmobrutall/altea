import { afterAll } from "vitest";
import "@altea/altea/server/context.node"; // register server context storage first
import "@altea/altea/server/fluentOperations";
import "@altea/altea/server/dynamicQuery/fluentIncludeQuery";
import "@altea/altea/server";
import { Connector } from "@altea/altea/server/connection/connector";
import { SchemaBuilder } from "@altea/altea/server/schema";
import { OperationLogic } from "@altea/altea/server/operationLogic";
import { CultureInfoLogic } from "@altea/altea/server/cultureInfoLogic";
import { PropertyRouteLogic } from "@altea/altea/server/propertyRouteLogic";
import { CultureInfoEntity, cultureDisplayNames } from "@altea/altea/data/cultureInfoEntity";
import { PropertyRoute } from "@altea/altea/data/propertyRoute";
import { TranslatedInstanceLogic } from "../../server/TranslatedInstanceLogic";
import { TranslatedInstanceEntity } from "../../data/Translation";
import { ColorEntity } from "../data/catalog";

// Bootstrap for the translations suite. DB tests are gated on ALTEA_TRANSLATIONS_TEST_DB; the schema and
// rows are generated once, out of band, by `generateTranslationsEnvironment()` (the gen:* scripts).

export const hasDb = !!process.env.ALTEA_TRANSLATIONS_TEST_DB;

if (process.env["VITEST"])
    afterAll(async () => { await Connector.default?.closeConnection(); });

async function connectorFor(schema: SchemaBuilder["schema"], connStr: string): Promise<Connector> {
    if (connStr.startsWith("postgres")) {
        const { PostgresConnector } = await import("@altea/altea/server/connection/postgresConnector");
        return new PostgresConnector(schema, connStr);
    }
    const { SqlServerConnector } = await import("@altea/altea/server/connection/sqlServerConnector");
    return new SqlServerConnector(schema, connStr);
}

let started: Promise<Connector> | undefined;

// Connect + build the in-memory schema. No DDL, no seed.
export function start(): Promise<Connector> {
    return (started ??= (async () => {
        const sb = new SchemaBuilder();
        const connector = await connectorFor(sb.schema, process.env.ALTEA_TRANSLATIONS_TEST_DB!);
        Connector.default = connector;
        await connector.detectServerCapabilities();
        sb.settings.isPostgres = connector.isPostgres;

        OperationLogic.start(sb);
        CultureInfoLogic.start(sb);
        TranslatedInstanceLogic.start(sb, () => "en");
        sb.include(ColorEntity).withQuery();

        sb.complete();
        await connector.schema.initialize();
        return connector;
    })());
}

export async function generateTranslationsEnvironment(): Promise<Connector> {
    const connector = await start();
    await connector.cleanDatabase();
    await connector.schema.generationScript()?.executeNonQuery();
    await connector.schema.initialize();
    await seed();
    return connector;
}

// Red is translated to Spanish and to Argentinian Spanish, Green only to Spanish, Blue not at all.
async function seed(): Promise<void> {
    const cultures = new Map<string, CultureInfoEntity>();
    for (const name of ["en", "es", "es-AR", "fr"])
        cultures.set(name, await CultureInfoEntity.create({ name, ...cultureDisplayNames(name) }).save());

    const route = await (await PropertyRouteLogic.toPropertyRouteEntity(PropertyRoute.parse(ColorEntity, "name"))).save();

    const red = await ColorEntity.create({ code: "R", name: "Red" }).save();
    const green = await ColorEntity.create({ code: "G", name: "Green" }).save();
    await ColorEntity.create({ code: "B", name: "Blue" }).save();

    const translate = (color: ColorEntity, culture: string, translatedText: string): Promise<TranslatedInstanceEntity> =>
        TranslatedInstanceEntity.create({
            culture: cultures.get(culture)!,
            instance: color.toLite(),
            propertyRoute: route,
            rowId: null,
            translatedText,
            originalText: color.name,
        }).save();

    await translate(red, "es", "Rojo");
    await translate(red, "es-AR", "Colorado");
    await translate(green, "es", "Verde");
}
