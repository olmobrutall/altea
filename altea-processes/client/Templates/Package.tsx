import * as React from "react";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import SearchControl from "@altea/altea/client/SearchControl/SearchControl";
import type { FindOptions } from "@altea/altea/client/FindOptions";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import { PackageLineEntity, PackageLineLastProcessRowModel, type PackageEntity } from "../../data/Package";

export default function Package(p: { ctx: TypeContext<PackageEntity> }): React.JSX.Element {
    const e = p.ctx;
    const lines: FindOptions = {
        queryName: PackageLineLastProcessRowModel,
        filterOptions: [{ token: PackageLineLastProcessRowModel.token(q(l => l.package)), operation: "EqualTo", value: e.value }],
    };

    return (
        <div>
            <AutoLine ctx={e.subCtx(q(f => f.name))} />
            <SearchControl title={PackageLineEntity.nicePluralName()} showTitle="display-6" findOptions={lines} />
        </div>
    );
}
