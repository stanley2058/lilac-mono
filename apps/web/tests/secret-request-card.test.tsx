import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  isPendingSecretRequest,
  nativeSecretRequestSchema,
  type NativeSecretRequest,
  type SecretField,
  type TurnSlot,
} from "@stanley2058/lilac-client-protocol";
import { MessageIdentityContext } from "../src/components/message-identity";
import { MessageServicesContext, type MessageServices } from "../src/components/message-services";
import { SecretReply } from "../src/components/SecretReply";
import { SecretRequestCard } from "../src/components/SecretRequestCard";
import { pendingSecretRequest } from "../src/question-reply";

const prompt = {
  reason: "Publish the package.",
  url: "https://www.npmjs.com/settings/tokens",
};

function secretRequest(
  state: NativeSecretRequest["view"]["state"],
  respondentId = "alex",
  fields: SecretField[] = [{ name: "secret", label: "npm token", secret: true }],
) {
  return nativeSecretRequestSchema.parse({
    secretRequestId: "secret",
    requestId: "request",
    respondentId,
    historyGeneration: 0,
    label: "npm token",
    view: state === "pending" ? { state, ...prompt, fields } : { state },
  });
}

function pendingRequest(fields?: SecretField[], id = "secret") {
  const request = { ...secretRequest("pending", "alex", fields), secretRequestId: id };
  if (!isPendingSecretRequest(request)) throw new Error("Expected a pending request");
  return request;
}

function slotWith(request: NativeSecretRequest): TurnSlot {
  const id = request.secretRequestId;
  return {
    kind: "ready",
    slotId: id,
    turnId: id,
    position: 0,
    state: "running",
    messages: [
      { id, role: "assistant", parts: [{ type: "data-secret-request", id, data: request }] },
    ],
  };
}

function render(
  state: NativeSecretRequest["view"]["state"],
  respondentId = "alex",
  services: Partial<MessageServices> = {},
) {
  return renderToStaticMarkup(
    <MessageIdentityContext
      value={{ viewerId: "alex", agent: { displayName: "Lilac" }, users: new Map() }}
    >
      <MessageServicesContext
        value={{
          canEdit: true,
          resourceUrl: () => "",
          onAction: () => {},
          onReaction: () => {},
          questions: { onReply: () => {} },
          ...services,
        }}
      >
        <SecretRequestCard request={secretRequest(state, respondentId)} />
      </MessageServicesContext>
    </MessageIdentityContext>,
  );
}

describe("secret request card", () => {
  test("the respondent is sent to the composer", () => {
    const html = render("pending");
    expect(html).toContain("Secret needed");
    expect(html).toContain("npm token");
    expect(html).toContain("<button");
    expect(html).not.toContain("<input");
  });

  test("other viewers and viewers without edit access cannot answer", () => {
    for (const html of [
      render("pending", "morgan"),
      render("pending", "alex", { canEdit: false }),
      render("pending", "alex", { questions: undefined }),
    ]) {
      expect(html).toContain("Waiting for the secret");
      expect(html).not.toContain("<button");
    }
  });

  test("a settled request keeps only its label", () => {
    const html = render("saved");
    expect(html).toContain("Secret saved");
    expect(html).toContain("npm token");
  });
});

test("the reply panel masks the value and links to the page that has it", () => {
  const html = renderToStaticMarkup(
    <SecretReply request={pendingRequest()} onAnswer={async () => undefined} onExit={() => {}} />,
  );
  expect(html).toContain('type="password"');
  expect(html).toContain("Publish the package.");
  expect(html).toContain('href="https://www.npmjs.com/settings/tokens"');
});

test("a login masks only the password", () => {
  const request = pendingRequest([
    { name: "username", label: "Username", secret: false },
    { name: "password", label: "Password", secret: true },
  ]);
  const html = renderToStaticMarkup(
    <SecretReply request={request} onAnswer={async () => undefined} onExit={() => {}} />,
  );
  const typeOf = (name: string) =>
    /<input[^>]*>/gu.exec(html.slice(html.indexOf(`>${name}<`)))?.[0].match(/type="(\w+)"/)?.[1];
  expect(typeOf("Username")).toBe("text");
  expect(typeOf("Password")).toBe("password");
});

test("only the respondent's pending request opens the reply panel", () => {
  const slots = new Map<string, TurnSlot>([
    ["saved", slotWith(secretRequest("saved"))],
    ["first", slotWith(pendingRequest(undefined, "first"))],
    ["second", slotWith(pendingRequest(undefined, "second"))],
  ]);
  const find = (viewerId: string, chosenId?: string) =>
    pendingSecretRequest([...slots.keys()], (id) => slots.get(id), viewerId, chosenId)
      ?.secretRequestId;
  expect(find("alex")).toBe("first");
  expect(find("alex", "second")).toBe("second");
  expect(find("alex", "saved")).toBe("first");
  expect(find("morgan")).toBeUndefined();
});

test("a field named like an object member still starts empty", () => {
  const html = renderToStaticMarkup(
    <SecretReply
      request={pendingRequest([{ name: "constructor", label: "Builder", secret: false }])}
      onAnswer={async () => undefined}
      onExit={() => {}}
    />,
  );
  expect(html).toMatch(
    /<button[^>]*type="submit"[^>]*disabled|<button[^>]*disabled[^>]*type="submit"/u,
  );
  expect(html).not.toMatch(/placeholder="[^"]*secret/iu);
});
