import { WebBuilder, CustomType } from "@altea/altea/server/webApi";
import { PermissionLogic } from "@altea/altea/server/permissionLogic";
import { UnauthorizedAccessException } from "@altea/altea/server/exceptions";
import { ProcessPermission } from "../data/Processes";
import type { ProcessLogicState, ProcessHealth } from "../data/ProcessLogicState";
import { ProcessRunner } from "./ProcessRunner";
import { PackageLogic } from "./PackageLogic";
import { OperationLogic } from "@altea/altea/server/operationLogic";
import { getEntityPack } from "@altea/altea/server/operationServer";
import type { Entity } from "@altea/altea/data/entity";
import type { EntityPack } from "@altea/altea/data/entityPack";
import type { MultiOperationRequest } from "@altea/altea/data/operations";

// The panel's calls, plus the shutdown hook Signum registers on
// the host's ApplicationStopping token (altea's web host has no lifetime object, so it hooks the signals).
//
// The start/stop calls need no sleep before the panel's reload sees the new state:
// `startRunningProcesses` is awaited here, so there is nothing to sleep for.

export namespace ProcessesServer {
    let started = false;

    export function start(ws: WebBuilder): void {
        if (started)
            return;
        started = true;

        // The contextual "run this operation over the selection as a process" (ProcessClient's gear).
        ws.post("/api/processes/constructFromMany/:operationKey",
            { params: CustomType<{ operationKey: string }>(), req: CustomType<MultiOperationRequest>(), res: CustomType<EntityPack<Entity>>() },
            async (req, res) => {
                const { lites, args } = await req.jsonTyped() as MultiOperationRequest;
                const key = req.params.operationKey;
                const operation = OperationLogic.registeredOperations().find(s => s.key === key);
                if (operation == undefined)
                    throw new Error(`Operation '${key}' is not registered.`);
                const process = await PackageLogic.createPackageOperation(lites, operation, ...(args ?? []));
                res.jsonTyped(await getEntityPack(process));
            });

        ws.get("/api/processes/view",
            { res: CustomType<ProcessLogicState>() },
            async (_req, res) => {
                await assertAuthorized();
                res.jsonTyped(ProcessRunner.executionState());
            });

        // Anonymous ON PURPOSE: this is what a load balancer or monitor polls.
        ws.get("/api/processes/healthCheck",
            { res: CustomType<ProcessHealth>(), allowAnonymous: true },
            async (_req, res) => {
                const health = ProcessRunner.getHealthStatus();
                res.status(health.status === "Healthy" ? 200 : 503).jsonTyped(health);
            });

        ws.post("/api/processes/start",
            { req: CustomType<void>(), res: CustomType<ProcessLogicState>() },
            async (_req, res) => {
                await assertAuthorized();
                await ProcessRunner.startRunningProcesses();
                res.jsonTyped(ProcessRunner.executionState());
            });

        ws.post("/api/processes/stop",
            { req: CustomType<void>(), res: CustomType<ProcessLogicState>() },
            async (_req, res) => {
                await assertAuthorized();
                ProcessRunner.stopRunningProcesses();
                res.jsonTyped(ProcessRunner.executionState());
            });

        installShutdownHook();
    }

    let shutdownInstalled = false;
    export function installShutdownHook(): void {
        if (shutdownInstalled)
            return;
        shutdownInstalled = true;

        const stop = (): void => {
            if (ProcessRunner.running())
                ProcessRunner.stopRunningProcesses();
        };

        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        process.once("beforeExit", stop);
    }
}

async function assertAuthorized(): Promise<void> {
    if (!(await PermissionLogic.isAuthorized(ProcessPermission.ViewProcessPanel)))
        throw new UnauthorizedAccessException(`Not authorized for '${ProcessPermission.ViewProcessPanel.key}'`);
}
