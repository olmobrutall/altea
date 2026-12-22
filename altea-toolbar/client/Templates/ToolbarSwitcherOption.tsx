import * as React from "react";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import { EntityLine } from "@altea/altea/client/Lines/EntityLine";
import { IconTypeaheadLine } from "@altea/altea/client/Components/IconTypeahead";
import { useForceUpdate } from "@altea/altea/client/Hooks";
import type { ToolbarSwitcherEntity_Option } from "../../data/Toolbar";

// Port of Signum.Toolbar's Templates/ToolbarSwitcherOption.tsx — see port/Toolbar.md.
//
// One switcher option's detail editor. The menu reference is an `EntityLine`, as elsewhere in this module.

export default function ToolbarSwitcherOption(p: { ctx: TypeContext<ToolbarSwitcherEntity_Option> }): React.JSX.Element {
    const forceUpdate = useForceUpdate();
    const ctx = p.ctx;

    const ctx4 = ctx.subCtx({ labelColumns: 4 });

    return (
        <div>
            <EntityLine ctx={ctx.subCtx(q(f => f.toolbarMenu))} />
            <div className="row">
                <div className="col-sm-6">
                    <IconTypeaheadLine ctx={ctx4.subCtx(q(t => t.iconName))} onChange={() => forceUpdate()} />
                    <AutoLine ctx={ctx4.subCtx(q(t => t.iconColor))} onChange={() => forceUpdate()} />
                </div>
            </div>
        </div>
    );
}
