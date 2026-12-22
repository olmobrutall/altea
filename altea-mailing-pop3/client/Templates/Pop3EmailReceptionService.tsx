import * as React from "react";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import { CheckboxLine } from "@altea/altea/client/Lines/CheckboxLine";
import { EntityRepeater } from "@altea/altea/client/Lines/EntityRepeater";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import { useForceUpdate } from "@altea/altea/client/Hooks";
import { toInt } from "@altea/altea/data/basics";
import type { Pop3EmailReceptionServiceEntity } from "../../data/MailingPop3";

// The enableSSL / port flip happens HERE, where the user can see it — and only when the box is TOGGLED, so
// a deliberately unusual port is not overwritten on every deserialization.
export default function Pop3EmailReceptionService(p: { ctx: TypeContext<Pop3EmailReceptionServiceEntity> }): React.JSX.Element {
    const sc = p.ctx;
    const forceUpdate = useForceUpdate();

    return (
        <div>
            <AutoLine ctx={sc.subCtx(q(s => s.host))} />
            <CheckboxLine ctx={sc.subCtx(q(s => s.enableSSL))} onChange={() => {
                // The conventional POP3S / POP3 ports. No "mark modified" needed — changes are tracked by
                // diffing against a snapshot, so the write itself is the change.
                sc.value.port = toInt(sc.value.enableSSL ? 995 : 110);
                forceUpdate();
            }} />
            <AutoLine ctx={sc.subCtx(q(s => s.port))} />
            <AutoLine ctx={sc.subCtx(q(s => s.username))} />
            <AutoLine ctx={sc.subCtx(q(s => s.password), { readOnly: true })} />
            <AutoLine ctx={sc.subCtx(q(s => s.newPassword))} />
            <AutoLine ctx={sc.subCtx(q(s => s.readTimeout))} />
            <EntityRepeater ctx={sc.subCtx(q(s => s.clientCertificationFiles))} />
        </div>
    );
}
