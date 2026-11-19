// The entity HTTP API (Signum's EntitiesController.cs), on altea's typed `ws` wrapper (../webApi) —
// the server half of react/Navigator.API. Register on a SchemaBuilder's webBuilder:
//   EntitiesServer.start(sb.webBuilder);
//
// Each route declares { params?, req?, res? }: `params` types req.params (so req.params.type is a
// real string and req.params.id a PrimaryKey), the body is deserialized+typed (req.jsonTyped) and
// the response serialized+typed (res.jsonTyped) via the Serializer (entities/serializer). Types are
// resolved + inheritance-checked via Entity.resolveType. altea has no "controller" — this is a
// *Server module started with the web builder.
//
// TODO: efficient exists, primary-key coercion.
//
// There is intentionally NO `/api/save` route: a save is an OPERATION (executing the Save ExecuteSymbol
// via /api/operation/executeEntity), exactly like Signum — see operationServer.ts. The property write-gate
// therefore lives on the deserialize path (the server resolves the DB original implicitly), not here.

import { Entity } from "../data/entity";
import { Lite } from "../data/lite";
import { entityIntegrityCheckAsync } from "../data/validation";
import type { EntityPack } from "../data/entityPack";
import * as Database from "./Database";
import { table } from "./table";
import { getEntityPack } from "./operationServer";
import { ExecutionMode } from "./executionMode";
import { StandaloneRetrieval } from "./standaloneRetrieval";
import { WebBuilder, ArrayOf, Primitive, CustomType } from "./webApi";

export namespace EntitiesServer {

    export function start(ws: WebBuilder): void {

        ws.get("/api/entity/:type/:id",
            { params: CustomType<{ type: string; id: string }>(), res: Entity },
            async (req, res) => {
                const type = Entity.resolveType(req.params.type);
                StandaloneRetrieval.assertAllowed(type);
                const e = await Database.retrieve(type, type.parseId(req.params.id));
                // Signum's `using (ExecutionMode.ApiRetrievedScope(lite, "EntitiesController.GetEntity"))`:
                // the seam a view log hangs off. Opened AFTER the retrieve because the scope wants the
                // entity's lite, and closed after the response is serialised — which is what times it.
                const after = await ExecutionMode.apiRetrievedScope(e.toLite(), "EntitiesController.GetEntity");
                res.jsonTyped(e);
                await after?.();
            });

        ws.get("/api/fetchAll/:type",
            { params: CustomType<{ type: string }>(), res: ArrayOf(Entity) },
            async (req, res) => {
                const type = Entity.resolveType(req.params.type);
                StandaloneRetrieval.assertAllowed(type);
                const all = await table(type).toArray();
                return res.jsonTyped(all);
            });

        ws.get("/api/exists/:type/:id",
            { params: CustomType<{ type: string; id: string }>(), res: Primitive("bool") },
            async (req, res) => {
                let exists = true;
                const type = Entity.resolveType(req.params.type);
                StandaloneRetrieval.assertAllowed(type);
                try { await Database.retrieve(type, type.parseId(req.params.id)); }
                catch { exists = false; }
                return res.jsonTyped(exists);
            });

        ws.get("/api/entityPack/:type/:id",
            { params: CustomType<{ type: string; id: string }>(), res: CustomType<EntityPack<Entity>>() },
            async (req, res) => {
                const type = Entity.resolveType(req.params.type);
                StandaloneRetrieval.assertAllowed(type);
                const e = await Database.retrieve(type, type.parseId(req.params.id));
                const after = await ExecutionMode.apiRetrievedScope(e.toLite(), "EntitiesController.GetEntityPack");
                res.jsonTyped(await getEntityPack(e));
                await after?.();
            });

        ws.post("/api/entityPackEntity",
            { req: Entity, res: CustomType<EntityPack<Entity>>() },
            async (req, res) => {
                const entity = await req.jsonTyped();
                return res.jsonTyped(await getEntityPack(entity));
            });

        // Signum's EntitiesController.Lites (/api/liteModels): name a batch of thin lites. The client
        // sends the lites it could not name, and gets back one display string per lite IN ORDER — null
        // where the row is gone or the current user may not read it, so the caller keeps its fallback
        // rather than showing an empty box. altea has no separate lite MODEL (a custom lite carries its
        // fields on the lite itself and still renders through toStr), so the wire carries STRINGS.
        ws.post("/api/liteToStrings",
            { req: CustomType<Lite<Entity>[]>(), res: CustomType<(string | null)[]>() },
            async (req, res) => {
                const lites = (await req.jsonTyped()) ?? [];
                res.jsonTyped(await Database.toStrings(lites));
            });

        // The client's pre-flight "would this save?" check (FrameModal). Validate as the save would
        // (the "Saving" phase, strictest) and return a 400 ModelState if invalid, else 200.
        ws.post("/api/validateEntity",
            { req: Entity },
            async (req, res) => {
                const entity = await req.jsonTyped();
                const ic = await entityIntegrityCheckAsync(entity, "Saving");
                if (ic) { res.modelState(ic); return; }
                res.status(200).end();
            });

    }
}
