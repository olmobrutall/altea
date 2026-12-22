import * as React from "react";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import { EntityLine } from "@altea/altea/client/Lines/EntityLine";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import { Navigator } from "@altea/altea/client/Navigator";
import type { GrantEntity } from "../../data/AppGrants";

/**
 * Also rendered by the consent page (with `consent`): there the user cannot be changed. Read-only is set per line,
 * not through the context, so Host lines inserted next to them stay editable.
 */
export default function Grant(p: { ctx: TypeContext<GrantEntity>; consent?: boolean }): React.JSX.Element {
    const ctx = p.ctx.subCtx({ labelColumns: 3 });
    const isConsent = p.consent === true;

    const app = Navigator.useFetchInState(ctx.value.app);

    return (
        <div>
            <EntityLine ctx={ctx.subCtx(q(g => g.app))} readOnly helpText={app?.description} />
            <EntityLine ctx={ctx.subCtx(q(g => g.user))} readOnly={!ctx.value.isNew || isConsent} />
            {!ctx.value.isNew && !isConsent && <>
                <AutoLine ctx={ctx.subCtx(q(g => g.state))} readOnly />
                <AutoLine ctx={ctx.subCtx(q(g => g.creationDate))} readOnly />
                <AutoLine ctx={ctx.subCtx(q(g => g.lastLogin))} readOnly />
            </>}
        </div>
    );
}
