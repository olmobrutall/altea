import * as React from "react";
import { Tabs, Tab } from "react-bootstrap";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import { EntityRepeater } from "@altea/altea/client/Lines/EntityRepeater";
import { EntityTabRepeater } from "@altea/altea/client/Lines/EntityTabRepeater";
import { EntityDetail } from "@altea/altea/client/Lines/EntityDetail";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import { useForceUpdate } from "@altea/altea/client/Hooks";
import {
    EmailMasterTemplateEntity, EmailMasterTemplateEntity_Message, EmailTemplateMessage, EmailTemplateViewMessage,
} from "../../data/EmailTemplate";
import HtmlMonaco from "@altea/altea-monaco/client/HtmlMonaco";
import IFrameRenderer from "./IframeRenderer";
import { replaceCidImages, useObjectUrls } from "./CidImages";

// Port of Signum.Mailing's Templates/EmailMasterTemplate.tsx — the shared chrome a template's body is
// spliced into at `@[content]`.
export default function EmailMasterTemplate(p: { ctx: TypeContext<EmailMasterTemplateEntity> }): React.JSX.Element {
    const forceUpdate = useForceUpdate();
    const ctx = p.ctx;

    return (
        <div>
            <AutoLine ctx={ctx.subCtx(q(f => f.name))} />
            <AutoLine ctx={ctx.subCtx(q(f => f.isDefault))} />
            <Tabs id={ctx.prefix + "tabs"}>
                <Tab eventKey="messages" title={ctx.niceName(q(a => a.messages))}>
                    {/* One TAB per culture (Signum's EntityTabRepeater): the messages are alternatives the
                        user reads one at a time, and each carries a whole HTML editor + preview. */}
                    <EntityTabRepeater ctx={ctx.subCtx(q(a => a.messages))} avoidFieldSet onChange={forceUpdate}
                        onCreate={() => Promise.resolve(EmailMasterTemplateEntity_Message.create({}))}
                        getComponent={ctxMsg => <EmailMasterTemplateMessageComponent ctx={ctxMsg} invalidate={forceUpdate} />} />
                </Tab>
                <Tab eventKey="attachments" title={ctx.niceName(q(a => a.attachments))}>
                    {/* The row holds the attachment RULE in its @valueField (see data/EmailTemplate.ts). */}
                    <EntityRepeater ctx={ctx.subCtx(q(e => e.attachments))} avoidFieldSet onChange={forceUpdate}
                        getComponent={actx => <EntityDetail ctx={actx.subCtx(q(a => a.attachment))} />} />
                </Tab>
            </Tabs>
        </div>
    );
}

export function EmailMasterTemplateMessageComponent(p: {
    ctx: TypeContext<EmailMasterTemplateEntity_Message>;
    invalidate: () => void;
}): React.JSX.Element {
    const forceUpdate = useForceUpdate();
    const [showPreview, setShowPreview] = React.useState(false);
    const objectUrls = useObjectUrls();
    const ec = p.ctx;

    // An inline attachment is referenced as `<img src="cid:…">`, which only a mail client understands — so
    // the preview re-points each one at the ImageAttachment bytes travelling with the template.
    function manipulateDom(doc: Document): void {
        const template = p.ctx.tryFindParentCtx(EmailMasterTemplateEntity)?.value;
        if (template != null)
            replaceCidImages(doc, template.attachments.map(a => a.attachment), objectUrls.current);
    }

    return (
        <div className="sf-email-template-message">
            <AutoLine ctx={ec.subCtx(q(e => e.cultureInfo))} label={EmailTemplateViewMessage.Language.niceToString()}
                onChange={p.invalidate} />
            <HtmlMonaco ctx={ec.subCtx(q(e => e.text))}
                onChange={() => { if (showPreview) forceUpdate(); }} />
            <br />
            <button type="button" className="btn btn-link p-0" onClick={() => setShowPreview(!showPreview)}>
                {showPreview ? EmailTemplateMessage.HidePreview.niceToString() : EmailTemplateMessage.ShowPreview.niceToString()}
            </button>
            {showPreview && <IFrameRenderer style={{ width: "100%", minHeight: "800px" }} html={ec.value.text}
                manipulateDom={manipulateDom} />}
        </div>
    );
}
