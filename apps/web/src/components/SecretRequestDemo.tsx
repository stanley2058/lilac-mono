import { useState } from "react";
import { RotateCcw } from "lucide-react";
import {
  isPendingSecretRequest,
  type NativeSecretRequest,
  type SecretField,
} from "@stanley2058/lilac-client-protocol";
import { MessageIdentityContext } from "./message-identity";
import {
  MessageServicesContext,
  QuestionReplyContext,
  type MessageServices,
} from "./message-services";
import { SecretReply } from "./SecretReply";
import { SecretRequestCard } from "./SecretRequestCard";
import { IconButton } from "./ui";

const identities = {
  viewerId: "alex",
  agent: { displayName: "Lilac" },
  users: new Map(),
};
const baseServices: MessageServices = {
  canEdit: true,
  resourceUrl: () => "",
  onAction: () => {},
  onReaction: () => {},
};

function request(
  id: string,
  label: string,
  state: NativeSecretRequest["view"]["state"],
  respondentId = "alex",
  fields: SecretField[] = [{ name: "secret", label, secret: true }],
): NativeSecretRequest {
  return {
    secretRequestId: id,
    requestId: "demo-request",
    respondentId,
    historyGeneration: 0,
    label,
    view:
      state === "pending"
        ? {
            state,
            reason:
              "I need it to publish the preview package. A token limited to this package is enough.",
            url: "https://www.npmjs.com/settings/tokens",
            fields,
          }
        : { state },
  };
}

const settled = (["saved", "declined", "cancelled", "expired"] as const).map((state) =>
  request(state, "npm token", state),
);

const login: SecretField[] = [
  { name: "username", label: "Username", secret: false },
  { name: "password", label: "Password", secret: true },
];

function ReplyDemo({
  label,
  fields,
  failure,
}: {
  label: string;
  fields?: SecretField[];
  failure?: string;
}) {
  const [state, setState] = useState<"pending" | "saved" | "declined">("pending");
  const [replying, setReplying] = useState(true);
  const item = request("live", label, state, "alex", fields);
  function reset() {
    setState("pending");
    setReplying(true);
  }
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex justify-end">
        <IconButton label="Reset secret request demo" onClick={reset}>
          <RotateCcw />
        </IconButton>
      </div>
      <MessageServicesContext
        value={{ ...baseServices, questions: { onReply: () => setReplying(true) } }}
      >
        <QuestionReplyContext value={{ messageId: replying ? item.secretRequestId : undefined }}>
          <SecretRequestCard request={item} />
        </QuestionReplyContext>
      </MessageServicesContext>
      {isPendingSecretRequest(item) && replying ? (
        <SecretReply
          request={item}
          onExit={() => setReplying(false)}
          onAnswer={async (_id, answer) => {
            if (failure) return failure;
            setState(answer.kind === "save" ? "saved" : "declined");
            return undefined;
          }}
        />
      ) : null}
    </div>
  );
}

export function SecretRequestDemo() {
  return (
    <MessageIdentityContext value={identities}>
      <div className="grid grid-cols-1 gap-6 workspace:grid-cols-2">
        <ReplyDemo label="npm token" />
        <ReplyDemo label="Fails when you save" fields={login} failure="Connection unavailable" />
        <div className="flex min-w-0 flex-col gap-3 workspace:col-span-2">
          <MessageServicesContext value={baseServices}>
            <SecretRequestCard
              request={request("readonly", "sudo password for web-1", "pending", "morgan")}
            />
            {settled.map((item) => (
              <SecretRequestCard key={item.secretRequestId} request={item} />
            ))}
          </MessageServicesContext>
        </div>
      </div>
    </MessageIdentityContext>
  );
}
