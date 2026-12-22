import * as React from "react";
import { Tabs, Tab } from "react-bootstrap";
import { AutoLine } from "@altea/altea/client/Lines/AutoLine";
import type { TypeContext } from "@altea/altea/client/TypeContext";
import SearchControl from "@altea/altea/client/SearchControl/SearchControl";
import { ChatbotMessage, ChatMessageEntity, ChatMessageRole, ChatSessionEntity } from "../../data/ChatSession";

// Port of Signum.Agent's Templates/ChatSession.tsx — the session header plus two search tabs over its
// messages: the TRANSCRIPT and the token/price breakdown.
//
// altea divergences:
//  - the price tab drops the `expression<number>("Price")` columns: altea does not register `Price` /
//    `TotalPrice` as query expressions (see server/ChatbotLogic.ts's header for why), so the tab shows the
//    raw token counts with their sums, which is what those columns are computed from.
//  - `token(a => a.entity.toolCalls)` → `token(a => a.toolCalls)`: altea tokens are ROOTLESS.
export default function ChatSession(p: { ctx: TypeContext<ChatSessionEntity> }): React.JSX.Element {
    const ctx = p.ctx;
    const ctx4 = ctx.subCtx({ formGroupStyle: "Basic" });

    return (
        <div>
            <AutoLine ctx={ctx4.subCtx(q(n => n.title))} />

            <div className="row">
                <div className="col-sm-4">
                    <AutoLine ctx={ctx4.subCtx(q(n => n.languageModel))} />
                </div>
                <div className="col-sm-4">
                    <AutoLine ctx={ctx4.subCtx(q(n => n.user))} />
                </div>
                <div className="col-sm-4">
                    <AutoLine ctx={ctx4.subCtx(q(n => n.startDate))} />
                </div>
            </div>

            <Tabs id={ctx.prefix + "tabs"}>
                <Tab title={ChatMessageEntity.nicePluralName()} eventKey="messages">
                    <SearchControl findOptions={ChatMessageEntity.findOptions(token => ({
                        filterOptions: [
                            token(q(a => a.chatSession)).filter("EqualTo", ctx.value.toLite(), { frozen: true }),
                            token(q(a => a.role)).filter("DistinctTo", ChatMessageRole.System, {
                                pinned: { active: "NotCheckbox_Unchecked", column: 1, label: ChatbotMessage.ShowSystem.niceToString() },
                            }),
                        ],
                        columnOptionsMode: "ReplaceAll",
                        columnOptions: [
                            token(q(a => a.id)),
                            token(q(a => a.role)),
                            token(q(a => a.toolID)),
                            token(q(a => a.toolCalls)).count().column({ displayName: "# Tools" }),
                            token(q(a => a.content)),
                            token(q(a => a.exception)),
                        ],
                        orderOptions: [token(q(a => a.id)).order("Ascending")],
                    }))} />
                </Tab>

                <Tab title={ChatbotMessage.Price.niceToString()} eventKey="stats">
                    <SearchControl findOptions={ChatMessageEntity.findOptions(token => ({
                        filterOptions: [token(q(a => a.chatSession)).filter("EqualTo", ctx.value.toLite(), { frozen: true })],
                        columnOptionsMode: "ReplaceAll",
                        columnOptions: [
                            token(q(a => a.id)),
                            token(q(a => a.role)),
                            token(q(a => a.toolID)),
                            token(q(a => a.toolCalls)).count().column({
                                displayName: "# Tools",
                                summaryToken: token(q(a => a.toolCalls)).count().sum(),
                            }),
                            token(q(a => a.inputTokens)).column({ summaryToken: token(q(a => a.inputTokens)).sum() }),
                            token(q(a => a.cachedInputTokens)).column({ summaryToken: token(q(a => a.cachedInputTokens)).sum() }),
                            token(q(a => a.outputTokens)).column({ summaryToken: token(q(a => a.outputTokens)).sum() }),
                            token(q(a => a.reasoningOutputTokens)).column({ summaryToken: token(q(a => a.reasoningOutputTokens)).sum() }),
                        ],
                        orderOptions: [token(q(a => a.id)).order("Ascending")],
                    }))} />
                </Tab>
            </Tabs>
        </div>
    );
}
