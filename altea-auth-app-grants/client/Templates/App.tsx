import * as React from "react";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import { EntityTable } from "@altea/altea/client/Lines/EntityTable";
import { MultiValueLine } from "@altea/altea/client/Lines/MultiValueLine";
import SearchValueLine from "@altea/altea/client/SearchControl/SearchValueLine";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import { Navigator } from "@altea/altea/client/Navigator";
import { useForceUpdate } from "@altea/altea/client/Hooks";
import MessageModal from "@altea/altea/client/Modals/MessageModal";
import { AppClientType, AppGrantsMessage, AppOrigin, GrantEntity, type AppEntity } from "../../data/AppGrants";
import { AppGrantsClient } from "../AppGrantsClient";

export default function App(p: { ctx: TypeContext<AppEntity> }): React.JSX.Element {
    const ctx = p.ctx.subCtx({ labelColumns: 3 });
    const forceUpdate = useForceUpdate();
    // A client metadata document is the source of these: the next refresh would overwrite an edit.
    const fromMetadata = ctx.value.origin === AppOrigin.Metadata;

    async function generateSecret(): Promise<void> {
        const app = ctx.value.toLite();
        const secret = await AppGrantsClient.API.generateSecret(app, null);
        await MessageModal.show({
            title: AppGrantsMessage.GenerateSecret.niceToString(),
            message: <div>{AppGrantsMessage.CopyThisSecretNowItWillNotBeShownAgain.niceToString()}<pre className="mt-2 user-select-all">{secret}</pre></div>,
            buttons: "ok",
        });
        ctx.frame!.onReload(await Navigator.API.fetchEntityPack(app));
    }

    return (
        <div>
            <AutoLine ctx={ctx.subCtx(q(a => a.name))} />
            <AutoLine ctx={ctx.subCtx(q(a => a.description))} />
            <AutoLine ctx={ctx.subCtx(q(a => a.state))} readOnly />

            <fieldset className="mt-3">
                <legend className="lead">{AppGrantsMessage.OAuthClient.niceToString()}</legend>
                <AutoLine ctx={ctx.subCtx(q(a => a.origin))} readOnly />
                <AutoLine ctx={ctx.subCtx(q(a => a.clientId))} readOnly={fromMetadata} />
                <AutoLine ctx={ctx.subCtx(q(a => a.clientType))} onChange={forceUpdate} readOnly={fromMetadata} />
                <MultiValueLine ctx={ctx.subCtx(q(a => a.redirectUrls))} readOnly={fromMetadata} />
                {ctx.value.clientType === AppClientType.Confidential &&
                    <EntityTable ctx={ctx.subCtx(q(a => a.clientSecrets))} create={false}
                        columns={c => [
                            { property: q(s => s.description) },
                            { property: q(s => s.creationDate), template: sctx => <AutoLine ctx={sctx.subCtx(q(s => s.creationDate), { readOnly: true })} /> },
                            { property: q(s => s.expiresAt) },
                        ]}
                        extraButtons={() => ctx.value.isNew ? [] : [
                            <button key="generate" type="button" className="btn btn-sm btn-tertiary sf-generate-secret" onClick={() => void generateSecret()}>
                                {AppGrantsMessage.GenerateSecret.niceToString()}
                            </button>]} />}
            </fieldset>

            <fieldset className="mt-3">
                <legend className="lead">{AppGrantsMessage.Access.niceToString()}</legend>
                <AutoLine ctx={ctx.subCtx(q(a => a.skipConsent))} />
            </fieldset>

            {!ctx.value.isNew && <SearchValueLine ctx={ctx} findOptions={GrantEntity.findOptions(token => ({
                filterOptions: [token(q(g => g.app)).filter("EqualTo", ctx.value)],
            }))} />}
        </div>
    );
}
