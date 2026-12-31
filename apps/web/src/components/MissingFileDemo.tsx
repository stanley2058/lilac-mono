import type { ReadyTurnSlot } from "@stanley2058/lilac-client-protocol";
import { useState } from "react";
import { MessageServicesContext, type MessageServices } from "./message-services";
import { AgentTurn } from "./TimelineTurn";
import { Button } from "./ui/button";

const noop = () => {};
const slot: ReadyTurnSlot = {
  kind: "ready",
  slotId: "missing-file",
  turnId: "missing-file",
  position: 0,
  state: "failed",
  messages: [
    {
      id: "missing-file-prompt",
      role: "user",
      metadata: { authorId: "alex", inputId: "missing-file-input", inputMode: "prompt" },
      parts: [
        { type: "text", text: "Summarize the attached report." },
        {
          type: "data-resource",
          id: "report-part",
          data: {
            resourceId: "missing-file-report",
            name: "report.pdf",
            mediaType: "application/pdf",
            size: 48_213_000,
            state: "canceled",
          },
        },
      ],
    },
  ],
};

/** A message that Core gave up on, before and after its user sends it again. */
export function MissingFileDemo() {
  const [resent, setResent] = useState(false);
  const services: MessageServices = {
    canEdit: true,
    resourceUrl: (id) => id,
    onAction: noop,
    onReaction: noop,
    onResend: async () => {
      setResent(true);
      return true;
    },
  };
  return (
    <div className="flex flex-col gap-3">
      <MessageServicesContext value={services}>
        <AgentTurn slot={slot} onRewind={noop} onLoadMore={noop} />
      </MessageServicesContext>
      {resent ? (
        <Button variant="ghost" size="sm" className="self-start" onClick={() => setResent(false)}>
          Sent again. Reset
        </Button>
      ) : null}
    </div>
  );
}
