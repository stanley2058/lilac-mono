import { describe, expect, it } from "bun:test";
import { Result } from "better-result";

import type {
  NativeSecretRequestOutcome,
  NativeSecretRequestPort,
} from "@stanley2058/lilac-surface-native/tool-port";
import { createBuiltinRequestSecretPlugin } from "../../src/plugins/builtin/request-secret";
import { createRequestSecretTool } from "../../src/tools/request-secret";

const requestContext = {
  requestId: "request-1",
  requestDeliveryId: "delivery-1",
  requestClient: "native",
  sessionId: "native:thread",
  requestInitiatorSessionId: "native:thread",
  requestInitiator: { platform: "native", userId: "owner" },
  safetyMode: "trusted",
} as const;

function fixture(outcome: NativeSecretRequestOutcome) {
  const requests: Parameters<NativeSecretRequestPort>[0][] = [];
  const port: NativeSecretRequestPort = async (input) => {
    requests.push(input);
    return Result.ok(outcome);
  };
  const run = (context: Record<string, unknown>) =>
    createRequestSecretTool(port).execute!(
      { label: "npm token", reason: "Publish the package." },
      { toolCallId: "call", messages: [], context },
    );
  return { port, requests, run };
}

describe("request_secret", () => {
  it("is offered only to primary native runs that can read the file", async () => {
    const instance = await createBuiltinRequestSecretPlugin().create({} as never);
    const spec = instance.level1?.[0];
    if (!spec) throw new Error("request_secret spec is missing");
    const { port } = fixture({ status: "declined" });
    const context = {
      runtime: { requestNativeSecret: port },
      runProfile: "primary",
      subagentDepth: 0,
      requestContext,
    } as unknown as Parameters<typeof spec.isEnabled>[0];
    const withRequest = (change: object) =>
      ({ ...context, requestContext: { ...requestContext, ...change } }) as typeof context;

    expect(spec.supportsBatch).toBe(false);
    expect(spec.isEnabled(context)).toBe(true);
    expect(spec.isEnabled({ ...context, runtime: {} })).toBe(false);
    expect(spec.isEnabled({ ...context, runProfile: "general" })).toBe(false);
    expect(spec.isEnabled(withRequest({ safetyMode: "restricted" }))).toBe(false);
    expect(spec.isEnabled(withRequest({ requestInitiatorSessionId: "native:other" }))).toBe(false);
    expect(
      spec.isEnabled(
        withRequest({
          requestClient: "discord",
          requestInitiator: { platform: "discord", userId: "owner" },
        }),
      ),
    ).toBe(false);
  });

  it("asks the author of the current message and returns the file", async () => {
    const f = fixture({ status: "saved", files: { secret: "/data/requested-secrets/1" } });
    const result = await f.run({ ...requestContext, currentTurnUserId: "participant" });

    expect(result).toMatchObject({
      status: "saved",
      files: { secret: "/data/requested-secrets/1" },
    });
    expect(f.requests).toMatchObject([
      {
        threadId: "thread",
        requestId: "request-1",
        userId: "participant",
        content: {
          label: "npm token",
          reason: "Publish the package.",
          fields: [{ name: "secret", label: "npm token", secret: true }],
        },
      },
    ]);
  });

  it("returns no file when the user declines", async () => {
    const f = fixture({ status: "declined" });
    const result = await f.run(requestContext);
    expect(result).toMatchObject({ status: "declined" });
    expect(result).not.toHaveProperty("files");
  });

  it("masks fields unless told otherwise and requires distinct names", async () => {
    const { inputSchema } = createRequestSecretTool(fixture({ status: "declined" }).port);
    if (!("safeParse" in inputSchema)) throw new Error("Expected a Zod schema");
    const login = (...names: string[]) => ({
      label: "Login",
      reason: "Sign in.",
      fields: names.map((name) => ({ name, label: name })),
    });
    expect(inputSchema.safeParse(login("username", "password"))).toMatchObject({
      success: true,
      data: { fields: [{ secret: true }, { secret: true }] },
    });
    expect(inputSchema.safeParse(login("password", "password")).success).toBe(false);
  });

  it("rejects links that are not web pages", async () => {
    const { inputSchema } = createRequestSecretTool(fixture({ status: "declined" }).port);
    const input = { label: "Token", reason: "Deploy." };
    if (!("safeParse" in inputSchema)) throw new Error("Expected a Zod schema");
    expect(inputSchema.safeParse({ ...input, url: "https://example.com/tokens" }).success).toBe(
      true,
    );
    expect(inputSchema.safeParse({ ...input, url: "javascript:alert(1)" }).success).toBe(false);
  });
});
