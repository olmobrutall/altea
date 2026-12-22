import * as React from "react";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import { EntityLine } from "@altea/altea/client/Lines/EntityLine";
import { TextAreaLine } from "@altea/altea/client/Lines/TextAreaLine";
import SearchControl from "@altea/altea/client/SearchControl/SearchControl";
import type { FindOptions } from "@altea/altea/client/FindOptions";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import { PackageLineEntity, PackageLineLastProcessRowModel, type PackageOperationEntity } from "../../data/Package";

export default function PackageOperation(p: { ctx: TypeContext<PackageOperationEntity> }): React.JSX.Element {
    const e = p.ctx;
    const lines: FindOptions = {
        queryName: PackageLineLastProcessRowModel,
        filterOptions: [{ token: PackageLineLastProcessRowModel.token(q(l => l.package)), operation: "EqualTo", value: e.value }],
    };

    return (
        <div>
            <AutoLine ctx={e.subCtx(q(f => f.name))} />
            <EntityLine ctx={e.subCtx(q(f => f.operation))} readOnly={true} />
            <TextAreaLine ctx={e.subCtx(q(f => f.configString))} readOnly={false} />

            <fieldset>
                <legend>{PackageLineEntity.nicePluralName()}</legend>
                <SearchControl findOptions={lines} />
            </fieldset>
        </div>
    );
}
