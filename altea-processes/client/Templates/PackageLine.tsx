import * as React from "react";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import { EntityLine } from "@altea/altea/client/Lines/EntityLine";
import SearchValueLine from "@altea/altea/client/SearchControl/SearchValueLine";
import type { FindOptions } from "@altea/altea/client/FindOptions";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import type { PackageLineEntity } from "../../data/Package";
import { ProcessExceptionLineEntity } from "../../data/Processes";

export default function PackageLine(p: { ctx: TypeContext<PackageLineEntity> }): React.JSX.Element {
    const ctx = p.ctx.subCtx({ readOnly: true });
    const exceptions: FindOptions = {
        queryName: ProcessExceptionLineEntity,
        filterOptions: [{ token: ProcessExceptionLineEntity.token(q(e => e.line)), operation: "EqualTo", value: ctx.value }],
    };

    return (
        <div>
            <EntityLine ctx={ctx.subCtx(q(f => f.package))} />
            <EntityLine ctx={ctx.subCtx(q(f => f.target))} />
            <EntityLine ctx={ctx.subCtx(q(f => f.result))} />
            <AutoLine ctx={ctx.subCtx(q(f => f.finishTime))} />
            <SearchValueLine ctx={ctx} badgeColor="danger" findOptions={exceptions} />
        </div>
    );
}
