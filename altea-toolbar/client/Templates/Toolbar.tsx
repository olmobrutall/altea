import * as React from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import type { IconProp } from "@fortawesome/fontawesome-svg-core";
import type { BaseEntity, Entity, Type } from "@altea/altea/data/entity";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import type { TypeInfo } from "@altea/altea/data/reflection";
import { cleanTypeName } from "@altea/altea/data/registration";
import { Enum } from "@altea/altea/data/enum";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import { EntityLine } from "@altea/altea/client/Lines/EntityLine";
import { EntityTable, type EntityTableColumn } from "@altea/altea/client/Lines/EntityTable";
import { Navigator } from "@altea/altea/client/Navigator";
import { Finder } from "@altea/altea/client/Finder";
import { Constructor } from "@altea/altea/client/Constructor";
import SelectorModal from "@altea/altea/client/SelectorModal";
import { parseIcon, fallbackIcon } from "@altea/altea/client/Components/IconHelpers";
import { PermissionSymbol } from "@altea/altea/data/permissionSymbol";
import {
    ToolbarEntity, ToolbarMenuEntity, ToolbarSwitcherEntity, ToolbarElementType, ShowCount,
    type ToolbarElementBaseEntity, type ToolbarMenuEntity_Element, type ShowCountKeys,
} from "../../data/Toolbar";
import { ToolbarClient } from "../ToolbarClient";
import { ToolbarCount } from "../ToolbarCount";

// Port of Signum.Toolbar's Templates/Toolbar.tsx — see port/Toolbar.md.
//
// The Toolbar editor plus the shared ELEMENT TABLE both it and the ToolbarMenu editor use. That table is
// GENERIC over the row type (`ToolbarEntity_Element` / `ToolbarMenuEntity_Element`), because a `@part` row
// belongs to one owner and the two owners therefore have a row type each. A row is built with
// `Constructor.construct(ctor, props)`, the ctor coming from the collection's PropertyRoute, so the right
// row type is created for each owner.

export default function Toolbar(p: { ctx: TypeContext<ToolbarEntity> }): React.JSX.Element {
    const ctx = p.ctx;
    const ctx3 = ctx.subCtx({ labelColumns: 3 });
    return (
        <div>
            <div className="row">
                <div className="col-sm-7">
                    <AutoLine ctx={ctx3.subCtx(q(f => f.name))} />
                    <EntityLine ctx={ctx3.subCtx(q(e => e.owner))} />
                </div>

                <div className="col-sm-5">
                    <AutoLine ctx={ctx3.subCtx(q(f => f.location))} />
                    <AutoLine ctx={ctx3.subCtx(q(e => e.priority))} />
                </div>
            </div>
            <ToolbarElementTable ctx={ctx3.subCtx(q(a => a.elements))} />
        </div>
    );
}

/** The icon shown next to a content TYPE in the "what should this element point
 *  at?" selector — the toolbar's own four are hard-coded, everything else asks the registered config. */
function getDefaultIcon(ti: TypeInfo): IconProp | null {

    if (cleanTypeName(ti.ctor!) == cleanTypeName(ToolbarEntity))
        return "bars-staggered";

    if (cleanTypeName(ti.ctor!) == cleanTypeName(ToolbarMenuEntity))
        return "bars";

    if (cleanTypeName(ti.ctor!) == cleanTypeName(ToolbarSwitcherEntity))
        return "square-caret-down";

    if (cleanTypeName(ti.ctor!) == cleanTypeName(PermissionSymbol))
        return "key";

    const conf = ToolbarClient.configs()[cleanTypeName(ti.ctor!)];
    if (conf == null || conf.length == 0)
        return null;

    return conf.first().getDefaultIcon();
}

export function ToolbarElementTable<R extends ToolbarElementBaseEntity>({ ctx, extraColumns, withEntity }: {
    ctx: TypeContext<R[]>,
    extraColumns?: (EntityTableColumn<R, unknown> | null | undefined)[],
    withEntity?: boolean,
}): React.JSX.Element {

    function selectContentType(filter: (ti: TypeInfo) => boolean): Promise<TypeInfo | undefined> {
        const pr = ctx.memberInfo(q(ml => ml[0].content));
        return SelectorModal.chooseType(pr!.typeInfos().filter(filter), {
            size: "def" as any,
            buttonDisplay: ti => {
                const icon = getDefaultIcon(ti);

                if (icon == null)
                    return ti.getNiceName();

                return <><FontAwesomeIcon aria-hidden={true} icon={icon} /><span className="ms-2">{ti.getNiceName()}</span></>;
            },
        });
    }

    return (
        <EntityTable ctx={ctx} view
            filterRows={withEntity == undefined ? undefined : ctxs => ctxs.filter(a => (a.value as ToolbarElementBaseEntity as ToolbarMenuEntity_Element).withEntity === withEntity)}
            onCreate={pr => Constructor.construct(pr.type.getFunction() as Type<ToolbarElementBaseEntity>, {
                type: ToolbarElementType.Item,
                ...(withEntity == undefined ? {} : { withEntity }),
            }, pr) as Promise<R | undefined>}
            columns={c => [
                {
                    header: "Icon",
                    headerHtmlAttributes: { style: { width: "5%" } },
                    template: ctx => {
                        const icon = parseIcon(ctx.value.iconName);
                        const bgColor = (ctx.value.iconColor && ctx.value.iconColor.toLowerCase() == "var(--bs-body-bg)" ? "var(--bs-body-color)" : undefined);
                        return icon && <div>
                            <FontAwesomeIcon icon={fallbackIcon(icon)} style={{ backgroundColor: bgColor, color: ctx.value.iconColor ?? undefined, fontSize: "25px" }} />
                            {ctx.value.showCount && <ToolbarCount showCount={showCountName(ctx.value)} num={showCountName(ctx.value) == "Always" ? 0 : 1} />}
                        </div>;
                    },
                },
                { property: q(a => a.type), headerHtmlAttributes: { style: { width: "15%" } }, template: (ctx, row) => <AutoLine ctx={ctx.subCtx(q(a => a.type))} onChange={() => { row.forceUpdate(); }} /> },
                {
                    property: q(a => a.content), headerHtmlAttributes: { style: { width: "30%" } }, template: ctx => <EntityLine ctx={ctx.subCtx(q(a => a.content))}
                        onFind={() => selectContentType(ti => Navigator.isFindable(cleanTypeName(ti.ctor!))).then(ti => ti && Finder.find({ queryName: cleanTypeName(ti.ctor!) }))}
                        onCreate={() => selectContentType(ti => Navigator.isCreable(cleanTypeName(ti.ctor!))).then(ti => ti && Constructor.construct(cleanTypeName(ti.ctor!)) as Promise<Entity>)}
                    />,
                },
                { property: q(a => a.label), headerHtmlAttributes: { style: { width: "25%" } }, template: ctx => <AutoLine ctx={ctx.subCtx(q(a => a.label))} /> },
                { property: q(a => a.url), headerHtmlAttributes: { style: { width: "25%" } }, template: ctx => <AutoLine ctx={ctx.subCtx(q(a => a.url))} /> },
                ...(extraColumns ?? []),
            ]} />
    );
}

/** An element's `showCount` as its member NAME: the stored value is the enum ordinal, but the ToolbarCount
 *  badge speaks the wire form (like the rest of the client), so the conversion happens here. */
function showCountName(e: ToolbarElementBaseEntity): ShowCountKeys {
    return Enum.toName(ShowCount, e.showCount!);
}
