import * as React from "react";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import { EntityLine } from "@altea/altea/client/Lines/EntityLine";
import { ScheduleRuleWeekDaysEntity } from "../../data/Scheduler";

// The seven day checkboxes in a row, then the
// holiday calendar and whether its dates are the ONLY ones or the excluded ones.
export default function ScheduleRuleWeekDays(p: { ctx: TypeContext<ScheduleRuleWeekDaysEntity> }): React.JSX.Element {
    const ctx = p.ctx.subCtx({ formGroupStyle: "Basic" });
    return (
        <div>
            <div className="row">
                <div className="col-sm-6"><AutoLine ctx={ctx.subCtx(q(r => r.startingOn))} /></div>
            </div>
            <div className="row">
                <div className="col-sm-1"><AutoLine ctx={ctx.subCtx(q(r => r.monday))} /></div>
                <div className="col-sm-1"><AutoLine ctx={ctx.subCtx(q(r => r.tuesday))} /></div>
                <div className="col-sm-1"><AutoLine ctx={ctx.subCtx(q(r => r.wednesday))} /></div>
                <div className="col-sm-1"><AutoLine ctx={ctx.subCtx(q(r => r.thursday))} /></div>
                <div className="col-sm-1"><AutoLine ctx={ctx.subCtx(q(r => r.friday))} /></div>
                <div className="col-sm-1"><AutoLine ctx={ctx.subCtx(q(r => r.saturday))} /></div>
                <div className="col-sm-1"><AutoLine ctx={ctx.subCtx(q(r => r.sunday))} /></div>
            </div>
            <div className="row">
                <div className="col-sm-6"><EntityLine ctx={ctx.subCtx(q(r => r.calendar))} /></div>
                <div className="col-sm-6"><AutoLine ctx={ctx.subCtx(q(r => r.holiday))} /></div>
            </div>
        </div>
    );
}
