import * as React from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { ajaxGet, ajaxPost } from "@altea/altea/client/Services";
import * as AppContext from "@altea/altea/client/AppContext";
import { Navigator } from "@altea/altea/client/Navigator";
import { Operations, ContextualOperationContext, type ContextualOperationSettings } from "@altea/altea/client/Operations";
import { ContextualOperations } from "@altea/altea/client/Operations/ContextualOperations";
import type { ContextualMenuItem } from "@altea/altea/client/SearchControl/ContextualItems";
import SearchControlLoaded from "@altea/altea/client/SearchControl/SearchControlLoaded";
import { Dic } from "@altea/altea/data/globals";
import type { Entity } from "@altea/altea/data/entity";
import type { Lite } from "@altea/altea/data/lite";
import type { EntityPack } from "@altea/altea/data/entityPack";
import type { OperationSymbol, MultiOperationRequest } from "@altea/altea/data/operations";
import { ImportComponent } from "@altea/altea/client/ImportComponent";
import type { ClientBuilder } from "@altea/altea/client/ClientBuilder";
import {
    ProcessEntity, ProcessAlgorithmSymbol, ProcessExceptionLineEntity, ProcessPermission, ProcessMessage,
} from "../data/Processes";
import { PackageEntity, PackageOperationEntity, PackageLineEntity } from "../data/Package";
import type { ProcessLogicState } from "../data/ProcessLogicState";
import { registerSpecialAction } from "@altea/altea/client/OmniboxSpecialAction";
import { AuthClient } from "@altea/altea-auth/client/AuthClient";
import "./Processes.css";

// The panel route, the Process / Package editors, the PackageOperation contextual menu (run an operation
// over the selected rows as ONE process), and the typed HTTP client the panel calls.

declare module "@altea/altea/client/AppContext" {
    interface IClientState { processOperationSettings?: { [operationKey: string]: ContextualOperationSettings<any> }; }
}

export namespace ProcessClient {

    /** Signum's `packages` / `packageOperations`: which package views to register. The second also turns on the
     *  contextual "run as a process" gear, which shows only while `PackageOperationEntity` is viewable. */
    export interface StartOptions {
        packages?: boolean;
        packageOperations?: boolean;
    }

    export function start(cb: ClientBuilder, options: StartOptions = {}): void {
        cb.routes.push(
            { path: "/processes/view", element: <ImportComponent onImport={() => import("./ProcessPanelPage")} /> },
        );

        registerSpecialAction({
            key: "ProcessPanel",
            allowed: () => AuthClient.isPermissionAuthorized(ProcessPermission.ViewProcessPanel),
            onClick: () => Promise.resolve("/processes/view"),
        });

        cb.configure(ProcessEntity)
            .withView(() => import("./Templates/Process"))
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(p => p.id)),
                    token(q(p => p.algorithm)),
                    token(q(p => p.data)),
                    token(q(p => p.state)),
                    token(q(p => p.machineName)),
                    token(q(p => p.creationDate)),
                    token(q(p => p.executionStart)),
                    token(q(p => p.executionEnd)),
                    token(q(p => p.progress)),
                ],
            }));

        cb.configure(ProcessAlgorithmSymbol)
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(a => a.id)),
                    token(q(a => a.key)),
                ],
            }));

        cb.configure(ProcessExceptionLineEntity)
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(l => l.id)),
                    token(q(l => l.process)),
                    token(q(l => l.line)),
                    token(q(l => l.exception)),
                ],
            }));

        if (options.packages || options.packageOperations)
            cb.configure(PackageLineEntity).withView(() => import("./Templates/PackageLine"));

        if (options.packages)
            cb.configure(PackageEntity).withView(() => import("./Templates/Package"), { isCreable: "Never" });

        if (options.packageOperations)
            cb.configure(PackageOperationEntity).withView(() => import("./Templates/PackageOperation"), { isCreable: "Never" });

        monkeyPatchCreateContextualMenuItem();

        cb.configure(PackageEntity)
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(p => p.id)),
                    token(q(p => p.name)),
                ],
            }));
        cb.configure(PackageOperationEntity)
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(p => p.id)),
                    token(q(p => p.operation)),
                    token(q(p => p.name)),
                ],
            }));
        cb.configure(PackageLineEntity)
            .withQuerySettings(token => ({
                defaultColumns: [
                    token(q(l => l.id)),
                    token(q(l => l.package)),
                    token(q(l => l.target)),
                    token(q(l => l.result)),
                    token(q(l => l.finishTime)),
                ],
            }));
    }

    export function processOperationSettings(): { [operationKey: string]: ContextualOperationSettings<any> } {
        return AppContext.clientState.processOperationSettings ??= {};
    }

    /** How the process variant of a contextual operation behaves (visibility, its own click). */
    export function register<T extends Entity>(...settings: ContextualOperationSettings<T>[]): void {
        settings.forEach(s => Dic.addOrThrow(processOperationSettings(), s.operationSymbol, s));
    }

    let patched = false;
    function monkeyPatchCreateContextualMenuItem(): void {
        if (patched)
            return;
        patched = true;

        const base = ContextualOperationContext.prototype.createMenuItems;

        ContextualOperationContext.prototype.createMenuItems = function (this: ContextualOperationContext<any>): ContextualMenuItem[] {

            if (this.settings?.createMenuItems)
                return this.settings.createMenuItems(this);

            if (!Navigator.isViewable(PackageOperationEntity))
                return base.call(this);

            if (this.operationInfo.operationType == "Constructor" ||
                this.operationInfo.operationType == "ConstructorFromMany")
                return base.call(this);

            if (this.context.lites.length <= 1)
                return base.call(this);

            const processSettings = processOperationSettings()[this.operationInfo.key];

            if (processSettings != undefined) {
                if (processSettings.isVisible && !processSettings.isVisible(this))
                    return base.call(this);

                if (processSettings.hideOnCanExecute && this.canExecute != undefined)
                    return base.call(this);
            }

            const processOnClick = (me: React.MouseEvent<any>) => {
                this.event = me;
                void (processSettings?.onClick ? processSettings.onClick(this) : defaultConstructProcessFromMany(this));
            };

            return [{
                fullText: this.operationInfo.niceName, menu: <ContextualOperations.OperationMenuItem coc={this}
                    extraButtons={<span className="process-contextual-icon" onClick={processOnClick} title={ProcessMessage.ProcessSettings.niceToString()}><FontAwesomeIcon aria-hidden={true} icon="gear" /></span>} />
            } as ContextualMenuItem];
        };
    }

    export async function defaultConstructProcessFromMany(coc: ContextualOperationContext<Entity>, ...args: any[]): Promise<void> {
        const event = coc.event!;

        event.preventDefault();
        event.stopPropagation();

        const lites = coc.context.container instanceof SearchControlLoaded ?
            await coc.context.container.askAllLites(coc.context, coc.operationInfo.niceName) :
            coc.context.lites;

        if (lites == null)
            return;

        coc = ContextualOperations.cloneWithPrototype(coc, { context: { ...coc.context, lites } });

        const conf = await ContextualOperations.confirmInNecessary(coc);
        if (!conf)
            return;

        const pack = await API.processFromMany<Entity>(coc.context.lites, coc.operationInfo.key, args);
        if (!pack || !pack.entity)
            return;

        const es = Navigator.getSettings(pack.entity.getType());
        if (es?.avoidPopup || event.ctrlKey || event.button == 1)
            Navigator.createInCurrentTab(pack);
        else
            await Navigator.view(pack);
    }

    export namespace API {

        export function processFromMany<T extends Entity>(lites: Lite<T>[], operationKey: string | OperationSymbol, args?: any[]): Promise<EntityPack<ProcessEntity>> {
            return ajaxPost({ url: "/api/processes/constructFromMany/" + Operations.API.getOperationKey(operationKey) }, { lites: lites, args: args } as MultiOperationRequest);
        }

        export function view(): Promise<ProcessLogicState> {
            return ajaxGet({ url: "/api/processes/view", avoidNotifyPendingRequests: true });
        }

        export function start(): Promise<ProcessLogicState> {
            return ajaxPost({ url: "/api/processes/start" }, undefined);
        }

        export function stop(): Promise<ProcessLogicState> {
            return ajaxPost({ url: "/api/processes/stop" }, undefined);
        }
    }
}
