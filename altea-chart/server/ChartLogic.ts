import type { SchemaBuilder } from "@altea/altea/server/schema/schemaBuilder";
import { ChartScriptLogic } from "./ChartScriptLogic";
import { ChartServer } from "./ChartServer";
import "../data/ChartPermissions"; // evaluate the module so ChartPermission.ViewCharting registers (auto-seeded)
import { UserChartTokenSync } from "./UserChartTokenSync";
import { TokenMigrationLogic } from "@altea/altea-user-assets/server/TokenMigrationLogic";
import { PermissionLogic } from "@altea/altea/server/permissionLogic";
import { ChartPermission } from "../data/ChartPermissions";
import { OmniboxParser } from "@altea/altea-omnibox/server/OmniboxParser";
import { ChartOmniboxResultGenerator } from "./ChartOmniboxResultGenerator";
import { UserChartOmniboxResultGenerator } from "./UserChartOmniboxResultGenerator";
import { UserChartLogic } from "./UserChartLogic";

// Port of Signum.Chart/ChartLogic.cs (Start). Registers the ChartScript catalog + symbol table and, when a
// web host is present, the HTTP surface.
//
// altea divergences (MVP):
//  - Signum calls `QueryLogic.Start(sb)` + `PermissionLogic.RegisterTypes(typeof(ChartPermission))`. altea
//    starts QueryLogic from the app starter, and a declared PermissionSymbol (ChartPermission.ViewCharting)
//    is auto-seeded by AuthLogic's PermissionSymbol SymbolLogic once its module is evaluated (the import
//    above), so neither call is needed here.
//  - ColorPaletteLogic and UserChartLogic are started by the host, each on its own.
//  - Signum's ExecuteChart / ToQueryRequest are not ported here: chart execution is client-side (the client
//    builds the QueryRequest and calls the generic query API).

export namespace ChartLogic {
    // Signum's ChartLogic.Start(sb, googleMapsChartScripts, svgMapUrls?). altea skips googleMaps; svgMapUrls
    // (when provided and non-empty) registers the opt-in SvgMap chart with that list of served SVG map URLs.
    export function start(sb: SchemaBuilder, svgMapUrls?: string[]): void {
        // Token migrations (@altea/altea-user-assets): repair this module's stored query tokens when a
        // schema rename invalidates them. GUARDED, because token migrations are opt-in per app — a host
        // that never starts them must not pay for a subscription that can never fire.
        if (TokenMigrationLogic.isStarted())
            UserChartTokenSync.register();

        if (sb.alreadyDefined(start))
            return;

        // Signum's `PermissionLogic.RegisterTypes(typeof(ChartPermission))`.
        PermissionLogic.registerContainer(ChartPermission);

        ChartScriptLogic.start(sb, svgMapUrls);

        if (sb.webBuilder) {
            ChartServer.start(sb.webBuilder);
            // The "Chart <Query>" and 'saved chart' omnibox suggestions, both registered from here as in
            // Signum. Inert when the omnibox module is not started.
            OmniboxParser.generators.push(new ChartOmniboxResultGenerator());
            OmniboxParser.generators.push(new UserChartOmniboxResultGenerator(UserChartLogic.autocomplete));
        }
    }
}
