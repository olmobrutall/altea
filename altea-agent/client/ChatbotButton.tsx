import * as React from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faComments } from "@fortawesome/free-solid-svg-icons";
import { ErrorBoundary } from "@altea/altea/client/Components";
import { ajaxGet } from "@altea/altea/client/Services";
import { useAPI } from "@altea/altea/client/Hooks";
import "./ChatButton.css";

const ChatbotModal = React.lazy(() => import("./ChatbotModal"));

// Port of Signum.Agent's ChatbotButton.tsx — the floating button that opens the chat panel. The app renders
// it from its Layout (Southwind lazy-imports it there, as eastwind does).
//
// Renders nothing until the server confirms there is a default ChatbotLanguageModel: without one every
// question fails, so the button would only open a chat that cannot answer. The call is made here rather
// than through ChatbotClient, which would pull the whole chat bundle in for a yes/no.
export default function ChatbotButton(): React.ReactElement | null {
    const [showModal, setShowModal] = React.useState(false);

    const hasDefaultModel = useAPI(() => ajaxGet<boolean>({ url: "/api/chatbot/hasDefaultLanguageModel" }), []);

    if (!hasDefaultModel)
        return null;

    return (
        <>
            {!showModal && <button type="button"
                className="btn btn-primary chat-button shadow-lg rounded-circle"
                onClick={() => setShowModal(true)}
                aria-label="Chat">
                <FontAwesomeIcon icon={faComments} size="lg" />
            </button>}
            {showModal && (
                <ErrorBoundary>
                    <React.Suspense fallback={null}>
                        <ChatbotModal onClose={() => setShowModal(false)} />
                    </React.Suspense>
                </ErrorBoundary>
            )}
        </>
    );
}
