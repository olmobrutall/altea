import * as React from "react";
import { useAPI } from "@altea/altea/client/Hooks";
import { Operations } from "@altea/altea/client/Operations";
import { Navigator } from "@altea/altea/client/Navigator";
import { RenderEntity } from "@altea/altea/client/Lines/RenderEntity";
import { TypeContext } from "@altea/altea/client/TypeContext";
import { AppGrantsMessage, AppOperation, GrantOperation, type GrantEntity } from "../data/AppGrants";
import { AppGrantsClient } from "./AppGrantsClient";

/** The Grant (role, and whatever the Host adds through mixins) for the signed-in user to accept or deny. */
export default function ConsentForm(p: { query: Record<string, string>; submit: (decision: "allow" | "deny", grantId?: number | string) => void }): React.JSX.Element {
    const { query, submit } = p;
    const info = useAPI(() => AppGrantsClient.API.authorizeInfo(query["client_id"]!, query["redirect_uri"]!, query["resource"]), []);
    const [grant, setGrant] = React.useState<GrantEntity>();

    React.useEffect(() => {
        if (info == null || info.pendingApproval)
            return;

        if (info.grant != null) {
            // The user already allowed this App: continue silently, unless it asks to review it (prompt=consent).
            if (query["prompt"] !== "consent")
                submit("allow", info.grant.id);
            else
                void Navigator.API.fetchEntityPack(info.grant).then(pack => setGrant(pack.entity));
            return;
        }

        void Operations.API.constructFromLite(info.app, AppOperation.CreateGrant).then(pack => {
            if (pack == null)
                return;
            if (info.skipConsent)
                void allow(pack.entity);
            else
                setGrant(pack.entity);
        });
    }, [info]);

    async function allow(g: GrantEntity): Promise<void> {
        const pack = await Operations.API.executeEntity(g, GrantOperation.Save);
        submit("allow", pack.entity.id);
    }

    const subtitles = [
        // The name comes from the App's own document, unverified: the host serving it is what identifies it.
        info?.clientHost != null && <p key="host" className="text-muted mb-1 sf-client-host">{AppGrantsMessage.IdentifiedBy0.niceToString().formatHtml(<strong>{info.clientHost}</strong>)}</p>,
        info?.resource != null && <p key="resource" className="lead mb-1">{AppGrantsMessage.OnlyTo0.niceToString(info.resource)}</p>,
    ].filter(Boolean);

    const title = <div className="mb-4">
        <h2 className="mb-1">{AppGrantsMessage._0RequestsAccess.niceToString().formatHtml(
            <strong className="text-primary">{info?.app.toString() ?? "…"}</strong>)}</h2>
        {subtitles}
    </div>;

    if (info?.pendingApproval)
        return (
            <div className="container mt-4" style={{ maxWidth: 720 }}>
                {title}
                <div className="alert alert-warning sf-pending-approval">{AppGrantsMessage.TheApp0IsWaitingForAnAdministratorToApproveIt.niceToString(info.app.toString())}</div>
                <button type="button" className="btn btn-secondary sf-return" onClick={() => submit("deny")}>{AppGrantsMessage.Return.niceToString()}</button>
            </div>
        );

    if (info == null || grant == null)
        return <div className="container mt-4">{title}</div>;

    return (
        <div className="container mt-4" style={{ maxWidth: 720 }}>
            {title}
            <RenderEntity ctx={TypeContext.root(grant)} extraProps={{ consent: true }} />
            <div className="mt-3 d-flex gap-2">
                <button type="button" className="btn btn-primary sf-allow" onClick={() => void allow(grant)}>{AppGrantsMessage.Allow.niceToString()}</button>
                <button type="button" className="btn btn-secondary sf-deny" onClick={() => submit("deny")}>{AppGrantsMessage.Deny.niceToString()}</button>
            </div>
        </div>
    );
}
