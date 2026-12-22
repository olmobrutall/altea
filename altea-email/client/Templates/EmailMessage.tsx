import * as React from "react";
import { Tabs, Tab } from "react-bootstrap";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import { CheckboxLine } from "@altea/altea/client/Lines/CheckboxLine";
import { TextAreaLine } from "@altea/altea/client/Lines/TextAreaLine";
import { EntityLine } from "@altea/altea/client/Lines/EntityLine";
import { EntityDetail } from "@altea/altea/client/Lines/EntityDetail";
import { EntityRepeater } from "@altea/altea/client/Lines/EntityRepeater";
import { EntityTable } from "@altea/altea/client/Lines/EntityTable";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import { useForceUpdate } from "@altea/altea/client/Hooks";
import HtmlMonaco from "@altea/altea-monaco/client/HtmlMonaco";
import { EmailMessageEntity, EmailMessageState } from "../../data/EmailMessage";
import { EmailTemplateMessage } from "../../data/EmailTemplate";
import IFrameRenderer from "./IframeRenderer";
import { replaceCidImagesOfMessage, useObjectUrls } from "./CidImages";

// Port of Signum.Mailing's Templates/EmailMessage.tsx — the produced message: read-only unless it is still
// Created / Draft.
//
// An HTML body is edited in <HtmlMonaco/> (altea-monaco), a plain body in <TextAreaLine/>, with the
// live <IFrameRenderer/> preview below — as in Signum.
export default function EmailMessage(p: { ctx: TypeContext<EmailMessageEntity> }): React.JSX.Element {
    const forceUpdate = useForceUpdate();
    const editable = p.ctx.value.state === EmailMessageState.Created || p.ctx.value.state === EmailMessageState.Draft;
    const ctx = p.ctx.subCtx({ formGroupStyle: "Basic", readOnly: editable ? undefined : true });

    return (
        <Tabs id={ctx.prefix + "emailTabs"}>
            <Tab title={EmailMessageEntity.niceName()} eventKey="mainTab">
                <fieldset>
                    <legend>{EmailMessageEntity.niceName()}</legend>
                    <div className="row">
                        <div className="col-sm-2">
                            <AutoLine ctx={ctx.subCtx(q(f => f.state))} />
                            <AutoLine ctx={ctx.subCtx(q(f => f.creationDate))} />
                        </div>
                        <div className="col-sm-2">
                            <AutoLine ctx={ctx.subCtx(q(f => f.sent))} hideIfNull />
                            <AutoLine ctx={ctx.subCtx(q(f => f.receptionNotified))} hideIfNull />
                        </div>
                        <div className="col-sm-2">
                            <AutoLine ctx={ctx.subCtx(q(f => f.uniqueIdentifier))} />
                            <AutoLine ctx={ctx.subCtx(q(f => f.bodyHash))} hideIfNull />
                        </div>
                        <div className="col-sm-2">
                            <EntityLine ctx={ctx.subCtx(q(f => f.sentBy))} hideIfNull />
                            <EntityLine ctx={ctx.subCtx(q(f => f.exception))} hideIfNull />
                        </div>
                        <div className="col-sm-4">
                            <EntityLine ctx={ctx.subCtx(q(f => f.target), { labelColumns: 2 })} />
                            <EntityLine ctx={ctx.subCtx(q(f => f.template))} />
                        </div>
                    </div>
                </fieldset>

                <EntityDetail ctx={ctx.subCtx(q(f => f.from))} />
                <EntityRepeater ctx={ctx.subCtx(q(s => s.recipients))} avoidFieldSet onChange={forceUpdate} />

                <EntityTable ctx={ctx.subCtx(q(e => e.attachments))} hideIfNull columns={c => [
                    { property: q(a => a.file) },
                    { property: q(a => a.type) },
                    { property: q(a => a.contentId) },
                ]} />

                <AutoLine ctx={ctx.subCtx(q(f => f.subject), { labelColumns: 1 })} />
                <CheckboxLine ctx={ctx.subCtx(q(f => f.isBodyHtml))} inlineCheckbox onChange={forceUpdate} />
                {ctx.value.isBodyHtml
                    ? <div className="code-container">
                        <HtmlMonaco ctx={ctx.subCtx(q(f => f.body.text))} onChange={forceUpdate} />
                    </div>
                    : <TextAreaLine ctx={ctx.subCtx(q(f => f.body.text))} formGroupStyle="SrOnly"
                        valueHtmlAttributes={{ style: { height: "180px" } }} onChange={forceUpdate} />}

                <EmailMessageBodyPreview ctx={ctx} />
            </Tab>
        </Tabs>
    );
}

function EmailMessageBodyPreview(p: { ctx: TypeContext<EmailMessageEntity> }): React.JSX.Element {
    const [showPreview, setShowPreview] = React.useState(true);
    const objectUrls = useObjectUrls();

    // An inline attachment is referenced as `<img src="cid:…">`, which only a mail client understands. Its
    // download url cannot be used as an `<img src>` either — that route needs the Authorization header — so
    // the bytes are fetched through the app's own ajax and handed to the image as a blob url.
    function manipulateDom(doc: Document): void {
        replaceCidImagesOfMessage(doc, p.ctx.value, objectUrls.current);
    }

    if (!p.ctx.value.isBodyHtml)
        return <></>;

    return (
        <div className="sf-email-template-message">
            <br />
            <button type="button" className="btn btn-link p-0" onClick={() => setShowPreview(!showPreview)}>
                {showPreview ? EmailTemplateMessage.HidePreview.niceToString() : EmailTemplateMessage.ShowPreview.niceToString()}
            </button>
            {showPreview && <IFrameRenderer style={{ width: "100%", height: "800px" }} html={p.ctx.value.body.text}
                manipulateDom={manipulateDom} />}
        </div>
    );
}
