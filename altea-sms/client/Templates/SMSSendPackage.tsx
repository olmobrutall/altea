import * as React from "react";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import SearchControl from "@altea/altea/client/SearchControl/SearchControl";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import { SMSMessageEntity, type SMSSendPackageEntity } from "../../data/SMS";

// The package plus the messages it holds.
export default function SMSSendPackage(p: { ctx: TypeContext<SMSSendPackageEntity> }): React.JSX.Element {
    return (
        <div>
            <AutoLine ctx={p.ctx.subCtx(q(a => a.name))} />
            <SearchControl findOptions={SMSMessageEntity.findOptions(token => ({
                filterOptions: [{ token: token(q(a => a.sendPackage)), value: p.ctx.value }],
            }))} />
        </div>
    );
}
