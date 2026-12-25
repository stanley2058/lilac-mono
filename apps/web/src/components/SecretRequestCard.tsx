import { useContext } from "react";
import { Ban, CircleCheck, CircleX, KeyRound, TimerOff } from "lucide-react";
import {
  isPendingSecretRequest,
  type NativeSecretRequest,
} from "@stanley2058/lilac-client-protocol";
import { MessageIdentityContext } from "./message-identity";
import { useMessageServices } from "./message-services";
import { cardStyles, PendingReplyCard, settledStyles } from "./QuestionCard";

const endings = {
  saved: { label: "Secret saved", icon: CircleCheck, tone: "text-success" },
  declined: { label: "Secret declined", icon: Ban, tone: "text-muted-foreground" },
  cancelled: { label: "Secret request cancelled", icon: CircleX, tone: "text-muted-foreground" },
  expired: { label: "Secret request expired", icon: TimerOff, tone: "text-muted-foreground" },
} as const;

export function SecretRequestCard({ request }: { request: NativeSecretRequest }) {
  const { canEdit, questions } = useMessageServices();
  const { viewerId } = useContext(MessageIdentityContext);
  const { view } = request;
  if (view.state !== "pending") {
    const { state } = view;
    const { label, icon: Icon, tone } = endings[state];
    return (
      <section
        data-ui="secret-request-card"
        data-state={state}
        className={`${settledStyles} text-sm`}
      >
        <p className="m-0 flex min-h-7 min-w-0 items-center gap-2">
          <Icon aria-hidden="true" className={`size-4 shrink-0 ${tone}`} />
          <span className="min-w-0 flex-1 truncate">
            <span className="text-muted-foreground">{label}</span>
            <span className="font-medium text-foreground"> · {request.label}</span>
          </span>
        </p>
      </section>
    );
  }
  if (canEdit && questions && viewerId === request.respondentId)
    return (
      <PendingReplyCard
        ui="secret-request-card"
        icon={KeyRound}
        messageId={request.secretRequestId}
        title={request.label}
        waitingLabel="Secret needed"
        replyingLabel="Enter secret below"
        action="Enter secret"
      />
    );
  return (
    <section
      data-ui="secret-request-card"
      data-state="pending"
      data-readonly=""
      className={`${cardStyles} text-sm`}
    >
      <header className="flex min-h-7 min-w-0 items-center gap-2">
        <KeyRound aria-hidden="true" className="size-4 shrink-0 text-primary" />
        <h3 className="m-0 min-w-0 flex-1 text-sm font-semibold text-foreground wrap-anywhere">
          {request.label}
        </h3>
      </header>
      <p className="m-0 text-foreground whitespace-pre-wrap wrap-anywhere">{view.reason}</p>
      <p className="m-0 text-muted-foreground">Waiting for the secret</p>
    </section>
  );
}
