import { expect, test } from "bun:test";
import type { AgentPreparedContext } from "../../agent-adapter";
import { CodexAgentAdapter, codexRequestCodec, withCodexAudioInput } from "./adapter";
import { AgentExecutor } from "../../agent-executor";
import { createCodexConnectionOptions } from "./connection";
import { MockLanguageModelV4 } from "ai/test";
import type { AgentExecutionHost } from "../../agent-execution-host";
import { normalizeCodexWebSocketRequest } from "./compatibility";
import { Result } from "better-result";
import { AgentAdapterFailure } from "../../agent-adapter";
import {
  createResponsesDiagnostics,
  type ResponsesDiagnosticFields,
} from "../openai-responses/diagnostics";

test("Codex sends inline user and tool audio on replay without changing canonical files", async () => {
  const messages: AgentPreparedContext["messages"] = [
    {
      role: "user",
      content: [
        { type: "text", text: "Listen" },
        { type: "file", mediaType: "image", data: "iVBORw0KGgo=" },
        {
          type: "file",
          filename: "voice.wav",
          mediaType: "audio/wav",
          data: new Uint8Array([1, 2]),
          providerOptions: { openai: { promptCacheBreakpoint: { mode: "explicit" } } },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolName: "read",
          toolCallId: "clip",
          output: {
            type: "content",
            value: [
              {
                type: "file",
                mediaType: "audio/ogg; codecs=opus",
                data: { type: "data", data: "Aw==" },
              },
              { type: "image-data", mediaType: "image/png", data: "BA==" },
            ],
          },
        },
      ],
    },
  ];
  const before = structuredClone(messages);
  const encoded = (
    await codexRequestCodec.request({
      model: "gpt-6.3-astra",
      context: {
        scopeId: "scope",
        step: 1,
        system: "",
        tools: [],
        messages,
        canonicalMessages: messages,
      },
    })
  ).unwrap();
  const request = normalizeCodexWebSocketRequest(encoded).unwrap();
  expect<unknown>(request.input).toEqual([
    {
      role: "user",
      content: [
        { type: "input_text", text: "Listen" },
        { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=", detail: "auto" },
        {
          type: "input_audio",
          audio_url: "data:audio/wav;base64,AQI=",
          prompt_cache_breakpoint: { mode: "explicit" },
        },
      ],
    },
    {
      type: "function_call_output",
      call_id: "clip",
      output: [
        { type: "input_audio", audio_url: "data:audio/ogg;base64,Aw==" },
        { type: "input_image", image_url: "data:image/png;base64,BA==", detail: "auto" },
      ],
    },
  ]);
  expect(messages).toEqual(before);
});

test("Codex audio does not enable arbitrary user file types", () => {
  const options = { openai: { store: false } };
  expect(
    withCodexAudioInput(
      [
        {
          role: "user",
          content: [
            { type: "file", mediaType: "audio/wav", data: "AQ==" },
            { type: "file", mediaType: "video/mp4", data: "Ag==" },
          ],
        },
      ],
      options,
    ),
  ).toBe(options);
});

test("Codex encodes complete stateless replay before request normalization and preserves canonical metadata", async () => {
  const context: AgentPreparedContext = {
    scopeId: "scope",
    step: 0,
    system: "Base prompt\n\nWorkspace prompt",
    tools: [
      {
        name: "optional",
        description: "Optional property",
        inputSchemaJson: '{"type":"object","properties":{"name":{"type":"string"}}}',
      },
    ],
    canonicalMessages: [],
    messages: [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "",
            providerOptions: {
              openai: { itemId: "rs_1", reasoningEncryptedContent: "encrypted" },
              anthropic: { signature: "foreign-signature" },
            },
          },
          {
            type: "text",
            text: "reply",
            providerOptions: { openai: { itemId: "msg_1", phase: "commentary" } },
          },
          {
            type: "tool-call",
            toolCallId: "call_1",
            toolName: "optional",
            input: {},
            providerOptions: { openai: { itemId: "fc_1" } },
          },
        ],
      },
    ],
  };
  const before = structuredClone(context);
  const encoded = (
    await codexRequestCodec.request({
      model: "gpt-6-astra",
      context,
      providerOptions: {
        openai: {
          store: true,
          conversation: "stored-conversation",
          previousResponseId: "resp_stored",
          promptCacheKey: "cache-key",
          instructions: "Legacy instruction",
        },
      },
    })
  ).unwrap();
  const request = normalizeCodexWebSocketRequest(encoded).unwrap();
  expect(request.store).toBe(false);
  expect(request).not.toHaveProperty("instructions");
  expect(request.input[0]).toEqual({
    role: "developer",
    content: "Base prompt\n\nWorkspace prompt",
  });
  expect(request.prompt_cache_key).toBe("cache-key");
  expect<unknown[]>(request.input).toContainEqual({
    type: "reasoning",
    encrypted_content: "encrypted",
    summary: [],
  });
  expect(request.input.some((item) => item.type === "message" && item.role === "assistant")).toBe(
    true,
  );
  expect<unknown[]>(request.input).toContainEqual({
    type: "function_call",
    call_id: "call_1",
    name: "optional",
    arguments: "{}",
    status: "completed",
  });
  expect(request.tools?.[0]).toMatchObject({ strict: false });
  expect(JSON.stringify(request)).not.toContain("stored-conversation");
  expect(JSON.stringify(request)).not.toContain("resp_stored");
  expect(JSON.stringify(request)).not.toContain("foreign-signature");
  expect(context).toEqual(before);
});

test("Codex never exposes native steering even for gpt-6-astra", () => {
  const adapter = new CodexAgentAdapter(
    { model: new MockLanguageModelV4(), system: "system" },
    { model: "gpt-6-astra", transport: "websocket" },
  );
  const execution = adapter.createExecution({
    attemptId: "attempt",
    messages: [],
    host: {} as AgentExecutionHost,
  });
  expect(execution.capabilities.steering).toBe("boundary");
});

test("Codex opens its WebSocket with a stable UUID for each prompt cache key", async () => {
  const connectHeaders = async (promptCacheKey?: string) => {
    let headers: Record<string, string> | undefined;
    const adapter = new CodexAgentAdapter(
      {
        model: new MockLanguageModelV4(),
        system: "",
        providerOptions: promptCacheKey ? { openai: { promptCacheKey } } : undefined,
      },
      {
        model: "gpt-6.2-sol",
        transport: "websocket",
        resolveConnection: createCodexConnectionOptions({
          responsesTransport: "websocket",
          readTokens: async () => ({
            type: "oauth",
            access: "test-access",
            refresh: "test-refresh",
            expires: Number.MAX_SAFE_INTEGER,
          }),
        }),
        transportClient: {
          connect: async (settings) => {
            headers = settings.headers;
            return Result.err(
              new AgentAdapterFailure({
                reason: "unavailable",
                replaySafety: "safe",
                message: "test connection unavailable",
              }),
            );
          },
          close() {},
        },
      },
    );
    await expect(new AgentExecutor({ system: "", adapter }).prompt("test")).rejects.toThrow();
    return headers;
  };

  const heartbeat = await connectHeaders("__heartbeat__");
  const id = heartbeat?.["session-id"];
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  expect(heartbeat).toMatchObject({
    authorization: "Bearer test-access",
    originator: "lilac",
    "thread-id": id,
    "x-client-request-id": id,
  });
  expect(await connectHeaders("__heartbeat__")).toEqual(heartbeat);
  expect((await connectHeaders("other"))?.["session-id"]).not.toBe(id);
  expect(await connectHeaders()).not.toHaveProperty("session-id");
});

test.each(["sse", "websocket"] as const)(
  "Codex %s diagnostics identify the provider and request attempt",
  async (transport) => {
    const records: { event: string; fields: ResponsesDiagnosticFields }[] = [];
    const diagnostics = createResponsesDiagnostics(
      {
        provider: "codex",
        model: "gpt-6-astra",
        requestId: "request-codex",
        sessionId: "session-codex",
      },
      (_level, event, fields) => records.push({ event, fields }),
    );
    const adapter = new CodexAgentAdapter(
      { model: new MockLanguageModelV4(), system: "" },
      {
        model: "gpt-6-astra",
        transport,
        diagnostics,
        resolveConnection: async () =>
          Result.err(
            new AgentAdapterFailure({
              reason: "unavailable",
              replaySafety: "safe",
              message: "test connection unavailable",
            }),
          ),
      },
    );
    const execution = adapter.createExecution({
      attemptId: "attempt-codex",
      messages: [],
      host: {
        signal: () => undefined,
        controlBoundary: async () => "continue",
      } as unknown as AgentExecutionHost,
    });
    if (transport === "websocket") {
      execution.start().unwrap();
      for await (const event of execution.events) {
        if (event.type === "terminal") expect(event.outcome.status).toBe("failed");
      }
    }
    expect(records[0]?.fields).toMatchObject({
      provider: "codex",
      requestId: "request-codex",
      sessionId: "session-codex",
      attemptId: "attempt-codex",
      transport,
      steering: "boundary",
    });
  },
);

test("an OAuth rejection in auto mode never switches to SSE", async () => {
  const events: string[] = [];
  const model = "gpt-6.3-astra";
  const diagnostics = createResponsesDiagnostics({ provider: "codex", model }, (_level, event) =>
    events.push(event),
  );
  const adapter = new CodexAgentAdapter(
    { model: new MockLanguageModelV4(), system: "" },
    {
      model,
      transport: "auto",
      diagnostics,
      resolveConnection: createCodexConnectionOptions({
        responsesTransport: "auto",
        readTokens: async () => ({
          type: "oauth",
          access: "expired",
          refresh: "fixture",
          expires: 0,
        }),
        writeTokens: async () => {},
      }),
    },
  );
  const agent = new AgentExecutor({ system: "test", adapter });
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_input, _init) => {
    calls++;
    return new Response(null, { status: 401 });
  }) as typeof fetch;
  try {
    await expect(agent.prompt("test")).rejects.toThrow();
    expect(calls).toBe(1);
  } finally {
    globalThis.fetch = original;
  }
  expect(events).toContain("execution.finished");
  expect(events).not.toContain("execution.fallback");
});
