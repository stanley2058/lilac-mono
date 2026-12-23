import { describe, expect, it } from "bun:test";
import {
  APICallError,
  jsonSchema,
  tool,
  type LanguageModel,
  type ModelMessage,
  type ToolExecuteFunction,
  type ToolModelMessage,
} from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { INTERRUPTED_TOOL_CALL_ERROR } from "../recovery-checkpoint";

import {
  AiSdkPiAgent,
  type AiSdkPiAgentOptions,
  extractToolCallsFromMessages,
  type IdleRecoveryResult,
} from "../ai-sdk-pi-agent";

function fakeModel(): LanguageModel {
  return {} as LanguageModel;
}

function zeroUsage() {
  return {
    inputTokens: {
      total: 0,
      noCache: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    outputTokens: {
      total: 0,
      text: 0,
      reasoning: 0,
    },
  };
}

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer PART>
    ? PART
    : never;

function finish(reason: "stop" | "tool-calls"): StreamPart {
  return {
    type: "finish",
    finishReason: { unified: reason, raw: reason },
    usage: zeroUsage(),
  };
}

function textParts(id: string, text: string): StreamPart[] {
  return [
    { type: "text-start", id },
    { type: "text-delta", id, delta: text },
    { type: "text-end", id },
  ];
}

function toolCallPart(toolCallId: string, toolName: string): StreamPart {
  return { type: "tool-call", toolCallId, toolName, input: "{}" };
}

function providerToolCallPart(toolCallId: string, toolName: string, input: string): StreamPart {
  return { type: "tool-call", toolCallId, toolName, input, providerExecuted: true };
}

function providerToolResultPart(
  toolCallId: string,
  toolName: string,
  input: unknown,
  result: string,
): StreamPart {
  // StreamPart has no `input` here, so a literal in the return position would not typecheck.
  const part = {
    type: "tool-result" as const,
    toolCallId,
    toolName,
    input,
    result,
    providerExecuted: true,
  };
  return part;
}

function interruptedResult(toolCallId: string, toolName: string): ModelMessage {
  const output = { type: "error-text" as const, value: INTERRUPTED_TOOL_CALL_ERROR };
  return { role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output }] };
}

function interruptedCall(prompt: string, toolCallId: string, toolName: string): ModelMessage[] {
  return [
    { role: "user", content: prompt },
    { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input: {} }] },
    interruptedResult(toolCallId, toolName),
  ];
}

function streamOf(...chunks: StreamPart[]) {
  return { stream: simulateReadableStream({ chunks }) };
}

function textStream(id: string, text: string) {
  return streamOf(...textParts(id, text), finish("stop"));
}

function toolCallStream(toolCallId: string, toolName: string) {
  return streamOf(toolCallPart(toolCallId, toolName), finish("tool-calls"));
}

type MockModelOptions = NonNullable<ConstructorParameters<typeof MockLanguageModelV4>[0]>;

function mockModel(doStream: MockModelOptions["doStream"]) {
  return new MockLanguageModelV4({ doStream });
}

function createAgent(options: Omit<AiSdkPiAgentOptions, "system">) {
  return new AiSdkPiAgent({ system: "test", ...options });
}

function noInputTool(execute: ToolExecuteFunction<unknown, unknown, unknown>) {
  return tool({
    inputSchema: jsonSchema({ type: "object", additionalProperties: false }),
    execute,
  });
}

function gate() {
  const entered = deferred();
  const released = deferred();
  return {
    entered: entered.promise,
    release: released.resolve,
    hold: () => {
      entered.resolve();
      return released.promise;
    },
  };
}

function retryableApiCallError(): APICallError {
  return new APICallError({
    message: "Service unavailable",
    url: "https://api.example.test/v1/messages",
    requestBodyValues: {},
    statusCode: 503,
    responseHeaders: { "retry-after-ms": "0" },
    isRetryable: true,
  });
}

function syntheticResultMessages(toolCallId: string): ModelMessage[] {
  return [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId,
          toolName: "subagent_result",
          input: { status: "resolved" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId,
          toolName: "subagent_result",
          output: { type: "text", value: "child result" },
        },
      ],
    },
  ];
}

function createPersistentAttemptAgent({
  toolCallId,
  laterFailure,
  attemptIdentity,
  ...handlers
}: {
  toolCallId: string;
  laterFailure: Error;
  attemptIdentity: () => string;
} & Pick<AiSdkPiAgentOptions, "turnBoundaryHandler" | "turnErrorHandler">) {
  let calls = 0;
  const model = mockModel(async () => {
    calls += 1;
    if (calls > 1) return streamOf({ type: "error", error: laterFailure });
    await agent.executeExternalToolCall({ toolCallId, toolName: "external_tool", input: {} });
    return textStream("first", "first response");
  });
  const agent: AiSdkPiAgent = createAgent({
    model,
    tools: { external_tool: noInputTool(() => "completed") },
    prepareModelCall: ({ payload }) => ({
      runtime: {
        model,
        executionMode: "provider-tools",
        persistentAttemptIdentity: attemptIdentity(),
        streamTextMaxRetries: 0,
      },
      payload,
    }),
    ...handlers,
  });
  return { agent, model };
}

async function searchWithoutReplay(...chunks: StreamPart[]) {
  const streamError = new Error("WebSocket closed before a terminal response event");
  const model = mockModel(streamOf(...chunks, { type: "error", error: streamError }));
  const retryReasons: string[] = [];
  const agent = createAgent({
    model,
    turnErrorHandler: async (_error, context) => {
      if (!context.retrySafety.canRetry) retryReasons.push(context.retrySafety.reason);
      return "retry" as const;
    },
  });

  await expect(agent.prompt("search")).rejects.toBe(streamError);

  expect(model.doStreamCalls).toHaveLength(1);
  expect(retryReasons).toEqual(["provider-executed-tool"]);
  return agent;
}

async function successfulToolOutput(agent: AiSdkPiAgent, prompt: string) {
  const toolErrors: boolean[] = [];
  agent.subscribe((event) => {
    if (event.type === "tool_execution_end") toolErrors.push(event.isError);
  });

  await agent.prompt(prompt);

  expect(toolErrors).toHaveLength(1);
  expect(toolErrors[0]).toBe(false);
  const toolMessage = agent.state.messages.find((message) => message.role === "tool");
  const part = toolMessage?.content[0];
  return part?.type === "tool-result" ? part.output : undefined;
}

function rejectOnAbort(
  abortSignal: AbortSignal | undefined,
  reason: string,
  onAbort?: () => void,
): Promise<string> {
  return new Promise((_resolve, reject) => {
    const abort = () => {
      onAbort?.();
      reject(new DOMException(reason, "AbortError"));
    };
    if (abortSignal?.aborted) abort();
    else abortSignal?.addEventListener("abort", abort, { once: true });
  });
}

function recordRunEnd(agent: AiSdkPiAgent): string[] {
  const events: string[] = [];
  agent.subscribe((event) => {
    if (event.type === "turn_abort") events.push(`${event.type}:${event.reason}`);
    if (event.type === "messages_reset") events.push(`${event.type}:${event.reason}`);
    if (event.type === "agent_end") events.push(event.type);
  });
  return events;
}

function hasToolResult(message: ModelMessage, toolCallId: string): message is ToolModelMessage {
  return (
    message.role === "tool" &&
    message.content.some((part) => part.type === "tool-result" && part.toolCallId === toolCallId)
  );
}

describe("AiSdkPiAgent model spec tracking", () => {
  it("stores initial modelSpecifier and updates on setModel", () => {
    const agent = createAgent({
      model: fakeModel(),
      modelSpecifier: "anthropic/claude-sonnet-4-5",
      reasoning: "high",
    });

    expect(agent.state.modelSpecifier).toBe("anthropic/claude-sonnet-4-5");
    expect(agent.state.reasoning).toBe("high");

    agent.setModel(fakeModel(), undefined, "openai/gpt-4.1-mini", "low");
    expect(agent.state.modelSpecifier).toBe("openai/gpt-4.1-mini");
    expect(agent.state.reasoning).toBe("low");

    agent.setModel(fakeModel());
    expect(agent.state.modelSpecifier).toBeUndefined();
    expect(agent.state.reasoning).toBeUndefined();

    agent.setExperimentalDownload(undefined);
  });

  it("does not schedule local execution when a tool result already exists", () => {
    expect(
      extractToolCallsFromMessages([
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "edit_file",
              input: { path: "note.txt" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-1",
              toolName: "edit_file",
              output: { type: "error-text", value: "already handled" },
            },
          ],
        },
      ]),
    ).toEqual([]);
  });

  it("normalizes stringified assistant tool-call inputs from constructor messages", () => {
    const callMessage = (toolCallId: string, input: string): ModelMessage => ({
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId,
          toolName: "edit_file",
          input,
        },
      ],
    });
    const resultMessage = (value: string): ModelMessage => ({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-1",
          toolName: "edit_file",
          output: { type: "error-text", value },
        },
      ],
    });
    const parsedCall = (toolCallId: string, input: unknown): ModelMessage => ({
      role: "assistant",
      content: [{ type: "tool-call", toolCallId, toolName: "edit_file", input }],
    });
    const agent = createAgent({
      model: fakeModel(),
      messages: [
        callMessage("call-1", '{"path":"note.txt","edits":[{"op":"replace","lines":["after"]}}'),
        resultMessage("first"),
        resultMessage("second"),
      ],
    });

    expect(agent.state.messages).toHaveLength(2);
    expect(agent.state.messages[0]).toEqual(
      parsedCall("call-1", { path: "note.txt", edits: [{ op: "replace", lines: ["after"] }] }),
    );
    expect(agent.state.messages[1]?.role).toBe("tool");

    agent.appendMessages([
      callMessage("call-2", '{"path":"note.txt","oldText":"before","newText":"after"}'),
    ]);
    expect(agent.state.messages[2]).toEqual(
      parsedCall("call-2", { path: "note.txt", oldText: "before", newText: "after" }),
    );

    agent.replaceMessages([callMessage("call-3", '{"path":"note.txt"}')]);
    expect(agent.state.messages).toHaveLength(1);
    expect(agent.state.messages[0]).toEqual(parsedCall("call-3", { path: "note.txt" }));
  });

  it("appends messages while idle", () => {
    const agent = createAgent({
      model: fakeModel(),
      messages: [{ role: "user", content: "hello" }],
    });

    agent.appendMessages([
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "subagent_result",
            input: { childRequestId: "child-1", status: "resolved" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "subagent_result",
            output: { type: "json", value: { ok: true } },
          },
        ],
      },
    ]);

    expect(agent.state.messages).toHaveLength(3);
    expect(agent.state.messages[1]?.role).toBe("assistant");
    expect(agent.state.messages[2]?.role).toBe("tool");
  });

  it("does not normalize constructor history or replacement input", () => {
    const constructorToolMessage: ToolModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "constructor-call",
          toolName: "history_tool",
          output: { type: "text", value: "constructor output" },
        },
      ],
    };
    const replacementToolMessage: ToolModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "replacement-call",
          toolName: "history_tool",
          output: { type: "text", value: "replacement output" },
        },
      ],
    };
    let normalizations = 0;
    const agent = createAgent({
      model: fakeModel(),
      messages: [constructorToolMessage],
      normalizeToolResultOutput: () => {
        normalizations += 1;
        return { type: "text", value: "normalized" };
      },
    });

    expect(agent.state.messages).toEqual([constructorToolMessage]);
    expect(normalizations).toBe(0);

    agent.replaceMessages([replacementToolMessage]);

    expect(agent.state.messages).toEqual([replacementToolMessage]);
    expect(normalizations).toBe(0);
  });

  it("continues after the SDK produces a tool result for invalid input", async () => {
    const model = mockModel([
      streamOf(
        {
          type: "tool-call",
          toolCallId: "read-invalid",
          toolName: "read_file",
          input: '{"start":{"line":1390}}',
        },
        finish("tool-calls"),
      ),
      textStream("text-1", "recovered"),
    ]);
    let executions = 0;
    const agent = createAgent({
      model,
      tools: {
        read_file: tool({
          inputSchema: jsonSchema(
            {
              type: "object",
              properties: {
                start: {
                  type: "object",
                  properties: {
                    type: { const: "line" },
                    line: { type: "number" },
                  },
                  required: ["type", "line"],
                },
              },
              required: ["start"],
              additionalProperties: false,
            },
            {
              validate: () => ({
                success: false,
                error: new Error("start.type is required"),
              }),
            },
          ),
          execute: () => {
            executions += 1;
            return "unexpected";
          },
        }),
      },
    });

    await agent.prompt("read from line 1390");

    expect(executions).toBe(0);
    expect(agent.state.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(agent.state.messages.at(-1)).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "recovered" }],
    });
  });

  it("bounds JSON normalization failures without marking successful execution failed", async () => {
    const model = mockModel([toolCallStream("call-1", "cycle_tool"), textStream("text-1", "done")]);

    const agent = createAgent({
      model,
      tools: {
        cycle_tool: tool({
          description: "returns a cyclic object",
          inputSchema: jsonSchema({
            type: "object",
            additionalProperties: false,
          }),
          execute: () => {
            const result: { ok: true; self?: unknown } = { ok: true };
            result.self = result;
            return result;
          },
        }),
      },
      normalizeToolResultOutput: () => {
        throw new Error("serialization failed");
      },
    });

    const output = await successfulToolOutput(agent, "call the cyclic tool");

    expect(output).toEqual({ type: "error-text", value: "[tool result is not JSON-serializable]" });
  });

  it("serializes non-finite successful tool outputs through JSON fallback", async () => {
    const model = mockModel([toolCallStream("call-1", "nan_tool"), textStream("text-1", "done")]);

    const agent = createAgent({
      model,
      tools: {
        nan_tool: tool({
          description: "returns NaN",
          inputSchema: jsonSchema({
            type: "object",
            additionalProperties: false,
          }),
          execute: () => Number.NaN,
        }),
      },
    });

    const output = await successfulToolOutput(agent, "call the NaN tool");

    expect(output).toEqual({ type: "json", value: null });
  });
});

describe("AiSdkPiAgent recovery checkpoints", () => {
  it("checkpoints a completed local tool result before the continuation model call", async () => {
    const checkpointEntered = deferred();
    const releaseCheckpoint = deferred();
    let resultCheckpoint: readonly ModelMessage[] | undefined;
    const model = mockModel([
      toolCallStream("lookup-1", "lookup"),
      textStream("answer", "used lookup result"),
    ]);
    const agent = createAgent({
      model,
      tools: {
        lookup: noInputTool(() => "local lookup result"),
      },
      recoveryCheckpointHandler: async (messages) => {
        if (!JSON.stringify(messages).includes("local lookup result")) return;
        resultCheckpoint = messages;
        checkpointEntered.resolve();
        await releaseCheckpoint.promise;
      },
    });

    const run = agent.prompt("look it up");
    await checkpointEntered.promise;

    expect(model.doStreamCalls).toHaveLength(1);
    expect(JSON.stringify(resultCheckpoint)).toContain("lookup-1");
    expect(JSON.stringify(resultCheckpoint)).toContain("local lookup result");

    releaseCheckpoint.resolve();
    await run;

    expect(model.doStreamCalls).toHaveLength(2);
  });

  it("checkpoints a local tool call before it runs and keeps that prefix for its result", async () => {
    const checkpoints: ModelMessage[][] = [];
    let beforeRun: ModelMessage[] | undefined;
    const agent = createAgent({
      model: mockModel([toolCallStream("deploy-1", "deploy"), textStream("answer", "done")]),
      tools: {
        deploy: noInputTool(() => {
          beforeRun = checkpoints.at(-1);
          return "deployed";
        }),
      },
      recoveryCheckpointHandler: (messages) => {
        checkpoints.push([...messages]);
      },
    });

    await agent.prompt("deploy it");

    expect(beforeRun).toEqual(interruptedCall("deploy it", "deploy-1", "deploy").slice(0, 2));
    const withResult = checkpoints.find((messages) => messages.at(-1)?.role === "tool");
    expect(withResult?.slice(0, -1)).toEqual(beforeRun!);
  });

  it("shares committed messages between the history and its checkpoints without a copy", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const question: ModelMessage = {
      role: "user",
      content: [{ type: "file", mediaType: "image/png", data: bytes }],
    };
    const checkpoints: (readonly ModelMessage[])[] = [];
    const agent = createAgent({
      model: mockModel([
        toolCallStream("lookup-1", "lookup"),
        toolCallStream("lookup-2", "lookup"),
        textStream("answer", "done"),
      ]),
      messages: [question, { role: "assistant", content: "seen" }],
      tools: { lookup: noInputTool(() => "found") },
      recoveryCheckpointHandler: (messages) => {
        checkpoints.push(messages);
      },
    });

    await agent.prompt("look it up twice");

    const history = agent.state.messages;
    expect(history).toHaveLength(8);
    expect(history[0]).not.toBe(question);
    expect(history[0]).toMatchObject({ content: [{ data: bytes }] });
    const [first, last] = [checkpoints[0]!, checkpoints.at(-1)!];
    expect(first).toHaveLength(3);
    for (const [index, message] of first.entries()) expect(message).toBe(history[index]!);
    for (const [index, message] of last.entries()) expect(message).toBe(history[index]!);
  });

  it("checkpoints delivered steering and its follow-up before the next model call", async () => {
    const checkpointEntered = deferred();
    const releaseCheckpoint = deferred();
    let deliveredCheckpoint: readonly ModelMessage[] | undefined;
    let deliveredInputIds: readonly string[] | undefined;
    const prematureInputIds: string[] = [];
    const model = mockModel([
      textStream("first", "initial answer"),
      textStream("second", "redirected"),
    ]);
    const agent = createAgent({
      model,
      recoveryCheckpointHandler: async (messages, canonicalInputIds) => {
        const includesDeliveredMessage = messages.some(
          (message) =>
            message.role === "user" && message.content === "queued follow-up\n\nchange direction",
        );
        if (!includesDeliveredMessage) prematureInputIds.push(...canonicalInputIds);
        if (!includesDeliveredMessage) return;
        deliveredCheckpoint = messages;
        deliveredInputIds = canonicalInputIds;
        checkpointEntered.resolve();
        await releaseCheckpoint.promise;
      },
    });
    const followUpId = agent.followUp("queued follow-up");
    const steeringId = agent.steer("change direction");

    const run = agent.prompt("start");
    await checkpointEntered.promise;

    expect(model.doStreamCalls).toHaveLength(1);
    expect(deliveredCheckpoint).toContainEqual({
      role: "user",
      content: "queued follow-up\n\nchange direction",
    });
    expect(prematureInputIds).toEqual([]);
    expect(deliveredInputIds).toEqual([followUpId, steeringId]);

    releaseCheckpoint.resolve();
    await run;

    expect(model.doStreamCalls).toHaveLength(2);
  });

  it("hands canonical input IDs off once the checkpoint handler accepts them", async () => {
    const checkpointAttempts: string[][] = [];
    const model = mockModel([
      textStream("first", "initial answer"),
      textStream("second", "redirected"),
    ]);
    const agent = createAgent({
      model,
      recoveryCheckpointHandler: (_messages, canonicalInputIds) => {
        if (canonicalInputIds.length === 0) return;
        checkpointAttempts.push([...canonicalInputIds]);
      },
    });
    const followUpId = agent.followUp("queued follow-up");
    const steeringId = agent.steer("change direction");

    await agent.prompt("start");

    expect(checkpointAttempts).toEqual([[followUpId, steeringId]]);
  });

  it("closes an interrupted sibling call in the checkpoint after idle recovery normalization", async () => {
    const checkpointGate = gate();
    let normalizedCheckpoint: readonly ModelMessage[] | undefined;
    let recovery: Promise<IdleRecoveryResult> | undefined;
    const model = mockModel([
      streamOf(
        toolCallPart("completed", "fast"),
        toolCallPart("incomplete", "slow"),
        finish("tool-calls"),
      ),
      textStream("recovered", "continued safely"),
    ]);
    const agent = createAgent({
      model,
      tools: {
        fast: noInputTool(() => "fast result"),
        slow: noInputTool((_input, { abortSignal }) => rejectOnAbort(abortSignal, "recovery")),
      },
      recoveryCheckpointHandler: async (messages) => {
        if (!JSON.stringify(messages).includes("fast result")) return;
        normalizedCheckpoint = messages;
        await checkpointGate.hold();
      },
    });
    agent.subscribe((event) => {
      if (event.type !== "tool_execution_end" || event.toolCallId !== "completed") return;
      recovery = agent.requestIdleRecovery(new Error("idle"), () => "retry");
    });

    const run = agent.prompt("run tools");
    await checkpointGate.entered;

    expect(model.doStreamCalls).toHaveLength(1);
    expect(JSON.stringify(normalizedCheckpoint)).toContain("completed");
    expect(JSON.stringify(normalizedCheckpoint)).toContain("fast result");
    expect(normalizedCheckpoint?.at(-1)).toEqual(interruptedResult("incomplete", "slow"));

    checkpointGate.release();
    await run;
    await expect(recovery).resolves.toEqual({ status: "retried" });

    expect(model.doStreamCalls).toHaveLength(2);
  });

  it("does not write checkpoints for streaming deltas alone", async () => {
    let checkpointCalls = 0;
    const checkpointCountsAtDeltas: number[] = [];
    const model = mockModel(
      streamOf(
        { type: "text-start", id: "answer" },
        { type: "text-delta", id: "answer", delta: "first" },
        { type: "text-delta", id: "answer", delta: " second" },
        { type: "text-end", id: "answer" },
        finish("stop"),
      ),
    );
    const agent = createAgent({
      model,
      recoveryCheckpointHandler: () => {
        checkpointCalls += 1;
      },
    });
    agent.subscribe((event) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        checkpointCountsAtDeltas.push(checkpointCalls);
      }
    });

    await agent.prompt("stream answer");

    expect(checkpointCountsAtDeltas).toEqual([1, 1]);
    expect(checkpointCalls).toBe(3);
  });
});

describe("AiSdkPiAgent streamText retries", () => {
  it("preserves AI SDK retries when no stream retry limit is supplied", async () => {
    let calls = 0;
    const model = mockModel(async () => {
      calls += 1;
      if (calls === 1) throw retryableApiCallError();
      return textStream("answer", "recovered");
    });
    const agent = createAgent({ model });

    await agent.prompt("retry internally");

    expect(model.doStreamCalls).toHaveLength(2);
  });

  it("lets a replacement runtime disable AI SDK retries for only that call", async () => {
    const originalModel = mockModel(async () => {
      throw new Error("original runtime must not be invoked");
    });
    const replacementModel = mockModel(async () => {
      throw retryableApiCallError();
    });
    const agent = createAgent({
      model: originalModel,
      streamTextMaxRetries: 1,
      prepareModelCall: ({ payload }) => ({
        runtime: {
          model: replacementModel,
          executionMode: "provider-tools",
          streamTextMaxRetries: 0,
        },
        payload,
      }),
    });

    await expect(agent.prompt("do not retry internally")).rejects.toBeInstanceOf(APICallError);

    expect(originalModel.doStreamCalls).toHaveLength(0);
    expect(replacementModel.doStreamCalls).toHaveLength(1);
  });

  it("lets an omitted replacement runtime retry limit inherit the constructor default", async () => {
    let calls = 0;
    const originalModel = mockModel(async () => {
      throw new Error("original runtime must not be invoked");
    });
    const replacementModel = mockModel(async () => {
      calls += 1;
      if (calls === 1) throw retryableApiCallError();
      return textStream("answer", "recovered");
    });
    const agent = createAgent({
      model: originalModel,
      streamTextMaxRetries: 1,
      prepareModelCall: ({ payload }) => ({
        runtime: {
          model: replacementModel,
          executionMode: "provider-tools",
        },
        payload,
      }),
    });

    await agent.prompt("inherit retry default");

    expect(originalModel.doStreamCalls).toHaveLength(0);
    expect(replacementModel.doStreamCalls).toHaveLength(2);
  });

  it("lets the agent handler control the exact call count when SDK retries are disabled", async () => {
    let calls = 0;
    let retries = 0;
    const model = mockModel(async () => {
      calls += 1;
      if (calls <= 2) throw retryableApiCallError();
      return textStream("answer", "recovered");
    });
    const agent = createAgent({
      model,
      streamTextMaxRetries: 0,
      turnErrorHandler: () => {
        retries += 1;
        return "retry";
      },
    });

    await agent.prompt("retry through the agent");

    expect(retries).toBe(2);
    expect(model.doStreamCalls).toHaveLength(3);
  });

  it("keeps provider-tool retry unsafe across outer calls of one persistent attempt", async () => {
    const laterFailure = new Error("later same-attempt failure");
    const retrySafety: boolean[] = [];
    const { agent, model } = createPersistentAttemptAgent({
      toolCallId: "persistent-tool",
      laterFailure,
      attemptIdentity: () => "candidate-a",
      turnBoundaryHandler: () => {
        if (model.doStreamCalls.length !== 1) return {};
        return { append: [{ role: "user", content: "continue" }] };
      },
      turnErrorHandler: (_error, context) => {
        retrySafety.push(context.retrySafety.canRetry);
        return "retry";
      },
    });

    await expect(agent.prompt("start")).rejects.toBe(laterFailure);
    expect(retrySafety).toEqual([false]);
    expect(model.doStreamCalls).toHaveLength(2);
  });

  it("resets provider-tool retry safety after installing a distinct persistent attempt", async () => {
    const nextAttemptFailure = new Error("new-attempt failure");
    const retrySafety: boolean[] = [];
    let attemptIdentity = "candidate-a";
    const { agent } = createPersistentAttemptAgent({
      toolCallId: "first-attempt-tool",
      laterFailure: nextAttemptFailure,
      attemptIdentity: () => attemptIdentity,
      turnErrorHandler: (_error, context) => {
        retrySafety.push(context.retrySafety.canRetry);
        return "fail";
      },
    });

    await agent.prompt("first attempt");
    attemptIdentity = "candidate-b";
    await expect(agent.prompt("second attempt")).rejects.toBe(nextAttemptFailure);
    expect(retrySafety).toEqual([true]);
  });
});

describe("AiSdkPiAgent provider stream parts", () => {
  it("emits custom, source, file, and reasoning-file updates without text or tools", async () => {
    const providerMetadata = { test: { itemId: "provider-item" } };
    const model = mockModel(
      streamOf(
        { type: "custom", kind: "test.redacted", providerMetadata },
        {
          type: "source",
          sourceType: "url",
          id: "url-source",
          url: "https://example.test/source",
          title: "URL source",
          providerMetadata,
        },
        {
          type: "source",
          sourceType: "document",
          id: "document-source",
          mediaType: "application/pdf",
          title: "Document source",
          filename: "source.pdf",
          providerMetadata,
        },
        {
          type: "file",
          mediaType: "text/plain",
          data: { type: "data", data: "ZmlsZQ==" },
          providerMetadata,
        },
        {
          type: "reasoning-file",
          mediaType: "application/json",
          data: { type: "data", data: "e30=" },
          providerMetadata,
        },
        finish("stop"),
      ),
    );
    const agent = createAgent({ model });
    const updates: Array<{ type: string; rawType: string; providerMetadata: unknown }> = [];
    let messageStarts = 0;
    let messageEnds = 0;
    agent.subscribe((event) => {
      if (event.type === "message_start" && event.message.role === "assistant") messageStarts += 1;
      if (event.type === "message_end" && event.message.role === "assistant") messageEnds += 1;
      if (event.type === "message_update") {
        updates.push({
          type: event.assistantMessageEvent.type,
          rawType: event.assistantMessageEvent.raw.type,
          providerMetadata: event.assistantMessageEvent.raw.providerMetadata,
        });
      }
    });

    await agent.prompt("provider parts");

    expect(messageStarts).toBe(1);
    expect(messageEnds).toBe(1);
    expect(updates.map(({ type, rawType }) => [type, rawType])).toEqual([
      ["custom", "custom"],
      ["source", "source"],
      ["source", "source"],
      ["file", "file"],
      ["reasoning_file", "reasoning-file"],
    ]);
    expect(updates.every((update) => update.providerMetadata === providerMetadata)).toBe(true);
  });

  it("normalizes response tool messages before events and the next model call", async () => {
    const model = mockModel([
      streamOf(
        toolCallPart("provider-1", "provider_one"),
        toolCallPart("provider-2", "provider_two"),
        finish("tool-calls"),
      ),
      streamOf(finish("stop")),
    ]);
    const normalizationContexts: Array<{
      toolCallId: string;
      toolName: string;
      bypassGenericOutputNormalizer?: boolean;
    }> = [];
    const toolEvents: ToolModelMessage[] = [];
    let executions = 0;
    const agent = createAgent({
      model,
      tools: {
        provider_one: tool({
          inputSchema: jsonSchema(
            { type: "object", additionalProperties: false },
            {
              validate: () => ({ success: false, error: new Error("raw provider one") }),
            },
          ),
          execute: () => {
            executions += 1;
            return "must not execute";
          },
        }),
        provider_two: tool({
          inputSchema: jsonSchema(
            { type: "object", additionalProperties: false },
            {
              validate: () => ({ success: false, error: new Error("raw provider two") }),
            },
          ),
          execute: () => {
            executions += 1;
            return "must not execute";
          },
        }),
      },
      genericOutputNormalizerBypassTools: new Set(["provider_one", "provider_two"]),
      normalizeToolResultOutput: (_output, context) => {
        normalizationContexts.push(context);
        return { type: "text", value: `normalized:${context.toolCallId}` };
      },
    });
    agent.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "tool") {
        toolEvents.push(event.message);
      }
    });

    await agent.prompt("use provider outputs");

    expect(executions).toBe(0);
    expect(normalizationContexts).toEqual([
      { toolCallId: "provider-1", toolName: "provider_one" },
      { toolCallId: "provider-2", toolName: "provider_two" },
    ]);
    expect(toolEvents).toHaveLength(1);
    expect(
      toolEvents[0]?.content.map((part) => (part.type === "tool-result" ? part.output : part)),
    ).toEqual([
      { type: "text", value: "normalized:provider-1" },
      { type: "text", value: "normalized:provider-2" },
    ]);
    expect(
      agent.state.messages.find(
        (message) =>
          message.role === "tool" &&
          message.content.some(
            (part) => part.type === "tool-result" && part.toolCallId === "provider-1",
          ),
      ),
    ).toEqual(toolEvents[0]);
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain("normalized:provider-1");
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain("normalized:provider-2");
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain("raw provider one");
  });

  it("classifies failures after response tool normalization as post-model", async () => {
    const localError = Object.assign(new Error("socket connection closed unexpectedly"), {
      code: "ECONNRESET",
    });
    const model = mockModel(async () => toolCallStream("provider-call", "provider_tool"));
    const phases: Array<string | undefined> = [];
    const retryReasons: string[] = [];
    let normalizations = 0;
    let switchAttempts = 0;
    const agent = createAgent({
      model,
      tools: {
        provider_tool: tool({
          inputSchema: jsonSchema(
            { type: "object", additionalProperties: false },
            { validate: () => ({ success: false, error: new Error("provider validation") }) },
          ),
        }),
      },
      normalizeToolResultOutput: (output) => {
        normalizations += 1;
        return output;
      },
      turnErrorHandler: (_error, context) => {
        phases.push(context.phase);
        if (!context.retrySafety.canRetry) retryReasons.push(context.retrySafety.reason);
        if (context.phase === "model-call" && switchAttempts === 0) {
          switchAttempts += 1;
          return "retry";
        }
        return "fail";
      },
    });
    agent.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "tool") throw localError;
    });

    await expect(agent.prompt("use provider tool")).rejects.toBe(localError);

    expect(normalizations).toBe(1);
    expect(phases).toEqual(["post-model"]);
    expect(retryReasons).toEqual(["post-model-phase"]);
    expect(switchAttempts).toBe(0);
    expect(model.doStreamCalls).toHaveLength(1);
  });
});

describe("AiSdkPiAgent queued steering and cancellation", () => {
  it("awaits ordinary steering preparation before queue removal or the next provider call", async () => {
    const model = mockModel([
      textStream("first", "initial answer"),
      textStream("second", "first steer"),
      textStream("third", "second steer"),
    ]);
    const hookGate = gate();
    const preparedIds: string[][] = [];
    const steeringMessageStarts: ModelMessage[] = [];
    let hookCalls = 0;
    const agent = createAgent({
      model,
      beforeSteeringDelivery: async ({ deliveryKind, batch }) => {
        expect(deliveryKind).toBe("queued");
        preparedIds.push(batch.map(({ id }) => id));
        hookCalls += 1;
        if (hookCalls === 1) {
          await hookGate.hold();
        }
      },
    });
    agent.subscribe((event) => {
      if (
        event.type === "message_start" &&
        event.message.role === "user" &&
        event.message.content !== "start"
      ) {
        steeringMessageStarts.push(event.message);
      }
    });
    const firstId = agent.steer("first steering");
    const secondId = agent.steer("second steering");

    const run = agent.prompt("start");
    await hookGate.entered;

    expect(agent.getQueuedSteeringIds()).toEqual([firstId, secondId]);
    expect(model.doStreamCalls).toHaveLength(1);
    expect(steeringMessageStarts).toEqual([]);

    hookGate.release();
    await run;

    expect(preparedIds).toEqual([[firstId], [secondId]]);
    expect(model.doStreamCalls).toHaveLength(3);
    expect(agent.getQueuedSteeringIds()).toEqual([]);
  });

  it("retains steering and emits no steering user message when preparation rejects", async () => {
    const model = mockModel(textStream("first", "initial answer"));
    const preparationError = new Error("history capture failed");
    const userMessageStarts: ModelMessage[] = [];
    const failures: Array<{
      deliveryKind: string;
      steeringIds: string[];
      error: string;
    }> = [];
    const agent = createAgent({
      model,
      beforeSteeringDelivery: () => {
        throw preparationError;
      },
    });
    agent.subscribe((event) => {
      if (event.type === "message_start" && event.message.role === "user") {
        userMessageStarts.push(event.message);
      }
      if (event.type === "steering_delivery_failed") {
        failures.push({
          deliveryKind: event.deliveryKind,
          steeringIds: event.steeringIds,
          error: event.error,
        });
      }
    });
    const steeringId = agent.steer("do not deliver");

    await agent.prompt("start");

    expect(agent.getQueuedSteeringIds()).toEqual([steeringId]);
    expect(model.doStreamCalls).toHaveLength(1);
    expect(agent.state.error).toBeUndefined();
    expect(failures).toEqual([
      {
        deliveryKind: "queued",
        steeringIds: [steeringId],
        error: preparationError.message,
      },
    ]);
    expect(userMessageStarts).toEqual([{ role: "user", content: "start" }]);
    expect(
      agent.state.messages.some(
        (message) => message.role === "user" && message.content === "do not deliver",
      ),
    ).toBe(false);
  });

  it("exposes all-mode steering batches in FIFO order and preserves follow-up ordering", async () => {
    const model = mockModel([
      textStream("first", "initial answer"),
      textStream("second", "steered answer"),
      textStream("third", "late steered answer"),
    ]);
    const firstHookEntered = deferred();
    const releaseFirstHook = deferred();
    const deliveries: Array<{
      batch: readonly { readonly id: string; readonly message: ModelMessage }[];
      canonicalMessages: readonly ModelMessage[];
    }> = [];
    const agent = createAgent({
      model,
      beforeSteeringDelivery: async ({ batch, canonicalMessages }) => {
        expect(Object.isFrozen(batch)).toBe(true);
        expect(batch.every((entry) => Object.isFrozen(entry))).toBe(true);
        expect(Object.isFrozen(canonicalMessages)).toBe(true);
        deliveries.push({ batch, canonicalMessages });
        if (deliveries.length === 1) {
          firstHookEntered.resolve();
          await releaseFirstHook.promise;
        }
      },
    });
    agent.setSteeringMode("all");
    agent.followUp("queued follow-up");
    const firstId = agent.steer("first steering");
    const secondId = agent.steer("second steering");

    const run = agent.prompt("start");
    await firstHookEntered.promise;

    agent.followUp("late follow-up");
    const lateId = agent.steer("late steering");
    expect(agent.getQueuedSteeringIds()).toEqual([firstId, secondId, lateId]);

    releaseFirstHook.resolve();
    await run;

    expect(deliveries).toEqual([
      {
        batch: [
          { id: firstId, message: { role: "user", content: "first steering" } },
          { id: secondId, message: { role: "user", content: "second steering" } },
        ],
        canonicalMessages: [
          {
            role: "user",
            content: "queued follow-up\n\nfirst steering",
          },
          { role: "user", content: "second steering" },
        ],
      },
      {
        batch: [{ id: lateId, message: { role: "user", content: "late steering" } }],
        canonicalMessages: [{ role: "user", content: "late follow-up\n\nlate steering" }],
      },
    ]);
    expect(deliveries[0]?.canonicalMessages.slice(0, 1)).toEqual([
      { role: "user", content: "queued follow-up\n\nfirst steering" },
    ]);
    expect(deliveries[0]?.canonicalMessages.slice(0, 2)).toEqual([
      { role: "user", content: "queued follow-up\n\nfirst steering" },
      { role: "user", content: "second steering" },
    ]);
    const firstCanonicalContent = "queued follow-up\n\nfirst steering";
    const firstCanonicalIndex = agent.state.messages.findIndex(
      (message) => message.role === "user" && message.content === firstCanonicalContent,
    );
    expect(agent.state.messages.slice(firstCanonicalIndex, firstCanonicalIndex + 2)).toEqual([
      { role: "user", content: firstCanonicalContent },
      { role: "user", content: "second steering" },
    ]);
    const providerPrefix = model.doStreamCalls[1]?.prompt.slice(-2);
    expect(providerPrefix?.map((message) => message.role)).toEqual(["user", "user"]);
    expect(providerPrefix?.[0]?.content).toEqual([{ type: "text", text: firstCanonicalContent }]);
    expect(providerPrefix?.[1]?.content).toEqual([{ type: "text", text: "second steering" }]);
    expect(
      agent.state.messages.some(
        (message) =>
          message.role === "user" && message.content === "late follow-up\n\nlate steering",
      ),
    ).toBe(true);
    expect(model.doStreamCalls).toHaveLength(3);
  });

  it("prepares steering only after local tool execution settles", async () => {
    const model = mockModel([
      toolCallStream("lookup-1", "lookup"),
      textStream("second", "steered answer"),
    ]);
    const toolEntered = deferred();
    const releaseTool = deferred();
    const hookEntered = deferred();
    const order: string[] = [];
    const agent = createAgent({
      model,
      tools: {
        lookup: noInputTool(async () => {
          toolEntered.resolve();
          await releaseTool.promise;
          order.push("tool-returned");
          return "result";
        }),
      },
      beforeSteeringDelivery: () => {
        order.push("hook");
        hookEntered.resolve();
      },
    });
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end") order.push("tool-execution-end");
    });
    agent.steer("after tools");

    const run = agent.prompt("start");
    await toolEntered.promise;

    expect(order).toEqual([]);
    expect(model.doStreamCalls).toHaveLength(1);

    releaseTool.resolve();
    await hookEntered.promise;
    await run;

    expect(order).toEqual(["tool-returned", "tool-execution-end", "hook"]);
    expect(model.doStreamCalls).toHaveLength(2);
  });

  it("does not prepare a successful steering batch again when the loop retries", async () => {
    const retryError = new Error("retry second provider call");
    const model = mockModel([
      textStream("first", "initial answer"),
      streamOf({ type: "error", error: retryError }),
      textStream("retry", "steered answer"),
    ]);
    const preparedIds: string[][] = [];
    const agent = createAgent({
      model,
      beforeSteeringDelivery: ({ batch }) => {
        preparedIds.push(batch.map(({ id }) => id));
      },
      turnErrorHandler: (_error, { retrySafety }) => (retrySafety.canRetry ? "retry" : "fail"),
    });
    const steeringId = agent.steer("prepare once");

    await agent.prompt("start");

    expect(preparedIds).toEqual([[steeringId]]);
    expect(model.doStreamCalls).toHaveLength(3);
    expect(model.doStreamCalls[2]?.prompt).toEqual(model.doStreamCalls[1]?.prompt);
  });

  it("retries failed queued preparation only after a naturally required tool continuation", async () => {
    const model = mockModel([
      toolCallStream("lookup-retry", "lookup"),
      textStream("continued", "tool continuation"),
      textStream("steered", "steered response"),
    ]);
    let hookCalls = 0;
    const agent = createAgent({
      model,
      tools: {
        lookup: noInputTool(() => "result"),
      },
      beforeSteeringDelivery: () => {
        hookCalls += 1;
        if (hookCalls === 1) throw new Error("first preparation failed");
      },
    });
    agent.steer("retry later");

    await agent.prompt("start");

    expect(hookCalls).toBe(2);
    expect(model.doStreamCalls).toHaveLength(3);
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain("retry later");
    expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain("retry later");
  });

  it("rejects native acknowledgement while a durable delivery is being prepared", async () => {
    const model = mockModel([
      textStream("first", "initial answer"),
      textStream("second", "steered"),
    ]);
    const hookGate = gate();
    const agent = createAgent({
      model,
      beforeSteeringDelivery: async () => {
        await hookGate.hold();
      },
    });
    const steeringId = agent.steer("exactly once");

    const run = agent.prompt("start");
    await hookGate.entered;

    expect(() => agent.acknowledgeSteeringDelivery(steeringId)).toThrow(
      "while its delivery is being prepared",
    );
    expect(agent.getQueuedSteeringIds()).toEqual([steeringId]);

    hookGate.release();
    await run;

    expect(
      agent.state.messages.filter(
        (message) => message.role === "user" && message.content === "exactly once",
      ),
    ).toHaveLength(1);
  });

  it("cooperatively aborts a blocked hook when cancellation happens before commit", async () => {
    const model = mockModel(textStream("first", "initial answer"));
    const hookEntered = deferred();
    const failures: string[] = [];
    const agent = createAgent({
      model,
      beforeSteeringDelivery: async ({ abortSignal }) => {
        hookEntered.resolve();
        await new Promise<void>((_resolve, reject) => {
          const rejectForAbort = () => reject(new Error("preparation aborted"));
          if (abortSignal?.aborted) {
            rejectForAbort();
            return;
          }
          abortSignal?.addEventListener("abort", rejectForAbort, { once: true });
        });
      },
    });
    agent.subscribe((event) => {
      if (event.type === "steering_delivery_failed") failures.push(event.error);
    });
    agent.steer("cancel before commit");

    const run = agent.prompt("start");
    await hookEntered.promise;
    agent.cancel();
    await run;

    expect(failures).toEqual(["preparation aborted"]);
    expect(agent.getQueuedSteeringIds()).toEqual([]);
    expect(
      agent.state.messages.some(
        (message) => message.role === "user" && message.content === "cancel before commit",
      ),
    ).toBe(false);
    expect(agent.state.error).toBeUndefined();
  });

  it("retains canonical steering when cancellation happens before a successful hook resolves", async () => {
    const model = mockModel(textStream("first", "initial answer"));
    const hookGate = gate();
    let hookSignal: AbortSignal | undefined;
    const agent = createAgent({
      model,
      beforeSteeringDelivery: async ({ abortSignal }) => {
        hookSignal = abortSignal;
        await hookGate.hold();
      },
    });
    agent.steer("committed before cancellation");

    const run = agent.prompt("start");
    await hookGate.entered;
    agent.cancel();
    expect(hookSignal?.aborted).toBe(true);
    hookGate.release();
    await run;

    expect(agent.getQueuedSteeringIds()).toEqual([]);
    expect(
      agent.state.messages.some(
        (message) => message.role === "user" && message.content === "committed before cancellation",
      ),
    ).toBe(true);
    expect(model.doStreamCalls).toHaveLength(1);
  });

  it("deeply isolates queued messages from caller and hook mutations", async () => {
    const model = mockModel([
      textStream("first", "initial answer"),
      textStream("second", "steered"),
    ]);
    const steeringMessage = {
      role: "user" as const,
      content: [
        {
          type: "text" as const,
          text: "original nested text",
          providerOptions: { test: { label: "original" } },
        },
      ],
    };
    const agent = createAgent({
      model,
      beforeSteeringDelivery: ({ batch, canonicalMessages }) => {
        const batchMessage = batch[0]?.message;
        if (batchMessage?.role === "user" && Array.isArray(batchMessage.content)) {
          const textPart = batchMessage.content[0];
          if (textPart?.type === "text") textPart.text = "hook-mutated batch";
        }
        const canonicalMessage = canonicalMessages[0];
        if (canonicalMessage?.role === "user" && Array.isArray(canonicalMessage.content)) {
          const textPart = canonicalMessage.content[0];
          if (textPart?.type === "text") textPart.text = "hook-mutated canonical";
        }
      },
    });
    agent.steer(steeringMessage);
    const callerPart = steeringMessage.content[0];
    if (!callerPart) throw new Error("expected caller text part");
    callerPart.text = "caller-mutated text";
    callerPart.providerOptions.test.label = "caller-mutated provider options";

    await agent.prompt("start");

    const delivered = agent.state.messages.find(
      (message) => message.role === "user" && Array.isArray(message.content),
    );
    expect(delivered).toEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "original nested text",
          providerOptions: { test: { label: "original" } },
        },
      ],
    });
  });

  it("clones AI SDK URL file data without retaining caller or hook aliases", async () => {
    const model = mockModel([
      textStream("first", "initial answer"),
      textStream("second", "steered"),
    ]);
    const originalUrl = new URL("data:text/plain;base64,b3JpZ2luYWw=");
    const steeringMessage: ModelMessage = {
      role: "user",
      content: [
        {
          type: "file",
          mediaType: "text/plain",
          filename: "direction.txt",
          data: { type: "url", url: originalUrl },
        },
      ],
    };
    const agent = createAgent({
      model,
      beforeSteeringDelivery: ({ batch, canonicalMessages }) => {
        for (const message of [batch[0]?.message, canonicalMessages[0]]) {
          if (message?.role !== "user" || !Array.isArray(message.content)) continue;
          const part = message.content[0];
          if (
            part?.type === "file" &&
            typeof part.data === "object" &&
            part.data !== null &&
            "type" in part.data &&
            part.data.type === "url"
          ) {
            expect(part.data.url).toBeInstanceOf(URL);
            part.data.url.hash = "hook-mutated";
          }
        }
      },
    });
    agent.steer(steeringMessage);
    originalUrl.hash = "caller-mutated";

    await agent.prompt("start");

    const delivered = agent.state.messages.find(
      (message) =>
        message.role === "user" &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === "file"),
    );
    expect(delivered?.content).toStrictEqual([
      {
        type: "file",
        mediaType: "text/plain",
        filename: "direction.txt",
        data: { type: "url", url: new URL("data:text/plain;base64,b3JpZ2luYWw=") },
      },
    ]);
  });

  it("fails clearly when a steering message is not safely cloneable", () => {
    const agent = createAgent({ model: fakeModel() });
    const unsupportedMessage = {
      role: "user" as const,
      content: "unsupported",
      callback: () => {},
    };

    expect(() => agent.steer(unsupportedMessage)).toThrow(
      "steering message: messages must be safely cloneable",
    );
    expect(agent.getQueuedSteeringIds()).toEqual([]);
  });

  it("prepares an awaited interrupt after local-tool settlement and delivers exactly once", async () => {
    const model = mockModel([
      toolCallStream("interrupt-tool", "lookup"),
      textStream("interrupted", "after interrupt"),
    ]);
    const toolGate = gate();
    const hookEntered = deferred();
    const order: string[] = [];
    const interruptContexts: Array<{
      ids: string[];
      canonicalMessages: readonly ModelMessage[];
    }> = [];
    const agent = createAgent({
      model,
      tools: {
        lookup: noInputTool(async () => {
          await toolGate.hold();
          order.push("tool-returned");
          return "result";
        }),
      },
      beforeSteeringDelivery: ({ deliveryKind, batch, canonicalMessages, abortSignal }) => {
        if (deliveryKind !== "interrupt") return;
        expect(abortSignal?.aborted).toBe(false);
        order.push("hook");
        interruptContexts.push({
          ids: batch.map((entry) => entry.id),
          canonicalMessages,
        });
        hookEntered.resolve();
      },
    });
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end") order.push("tool-execution-end");
    });

    const run = agent.prompt("start");
    await toolGate.entered;
    agent.followUp("interrupt follow-up");
    const firstId = agent.steer("first interrupt steering");
    const secondId = agent.steer("second interrupt steering");

    const interrupt = agent.interruptQueuedSteeringAsync();
    expect(order).toEqual([]);
    expect(agent.getQueuedSteeringIds()).toEqual([firstId, secondId]);

    toolGate.release();
    await hookEntered.promise;
    await expect(interrupt).resolves.toEqual({
      status: "interrupted",
      steeringIds: [firstId, secondId],
    });
    await run;

    expect(order).toEqual(["tool-returned", "tool-execution-end", "hook"]);
    const interruptMessages: ModelMessage[] = [
      { role: "user", content: "interrupt follow-up\n\nfirst interrupt steering" },
      { role: "user", content: "second interrupt steering" },
    ];
    expect(interruptContexts).toEqual([
      {
        ids: [firstId, secondId],
        canonicalMessages: interruptMessages,
      },
    ]);
    expect(interruptContexts[0]?.canonicalMessages.slice(0, 1)).toEqual([
      { role: "user", content: "interrupt follow-up\n\nfirst interrupt steering" },
    ]);
    expect(interruptContexts[0]?.canonicalMessages.slice(0, 2)).toEqual(interruptMessages);
    expect(agent.getQueuedSteeringIds()).toEqual([]);
    const interruptPrefixStart = agent.state.messages.findIndex(
      (message) =>
        message.role === "user" &&
        message.content === "interrupt follow-up\n\nfirst interrupt steering",
    );
    expect(agent.state.messages.slice(interruptPrefixStart, interruptPrefixStart + 2)).toEqual(
      interruptMessages,
    );
    const providerPrefix = model.doStreamCalls[1]?.prompt.slice(-2);
    expect(providerPrefix?.map((message) => message.role)).toEqual(["user", "user"]);
    expect(providerPrefix?.[0]?.content).toEqual([
      { type: "text", text: "interrupt follow-up\n\nfirst interrupt steering" },
    ]);
    expect(providerPrefix?.[1]?.content).toEqual([
      { type: "text", text: "second interrupt steering" },
    ]);
  });

  it("resumes without steering after stable-boundary interrupt preparation rejects", async () => {
    const model = mockModel(toolCallStream("rejected-interrupt-tool", "lookup"));
    const toolGate = gate();
    const resumedTransformGate = gate();
    const resumedInputs: ModelMessage[][] = [];
    const failures: string[] = [];
    let transformCalls = 0;
    let interruptHookCalls = 0;
    const agent = createAgent({
      model,
      tools: {
        lookup: noInputTool(async () => {
          await toolGate.hold();
          return "result";
        }),
      },
      canonicalModelCallPreflight: async (messages) => {
        transformCalls += 1;
        if (transformCalls === 2) {
          resumedInputs.push([...messages]);
          await resumedTransformGate.hold();
        }
      },
      beforeSteeringDelivery: ({ deliveryKind }) => {
        if (deliveryKind !== "interrupt") return;
        interruptHookCalls += 1;
        throw new Error("interrupt preparation failed");
      },
    });
    agent.subscribe((event) => {
      if (event.type === "steering_delivery_failed") failures.push(event.error);
    });

    const run = agent.prompt("start");
    await toolGate.entered;
    agent.followUp("retained follow-up");
    const steeringId = agent.steer("retained steering");
    const interrupt = agent.interruptQueuedSteeringAsync();
    expect(interruptHookCalls).toBe(0);

    toolGate.release();
    await expect(interrupt).resolves.toEqual({
      status: "failed",
      steeringIds: [steeringId],
      error: "interrupt preparation failed",
    });
    await resumedTransformGate.entered;

    expect(interruptHookCalls).toBe(1);
    expect(agent.getQueuedSteeringIds()).toEqual([steeringId]);
    expect(failures).toEqual(["interrupt preparation failed"]);
    expect(JSON.stringify(resumedInputs[0])).not.toContain("retained steering");
    expect(JSON.stringify(resumedInputs[0])).not.toContain("retained follow-up");

    agent.abort();
    resumedTransformGate.release();
    await run;
    expect(agent.getQueuedSteeringIds()).toEqual([steeringId]);
  });

  it("settles an awaited interrupt when cancellation wins during local-tool settlement", async () => {
    const model = mockModel(toolCallStream("cancelled-interrupt-tool", "lookup"));
    const toolGate = gate();
    let hookCalls = 0;
    const agent = createAgent({
      model,
      tools: {
        lookup: noInputTool(async () => {
          await toolGate.hold();
          return "result";
        }),
      },
      beforeSteeringDelivery: () => {
        hookCalls += 1;
      },
    });

    const run = agent.prompt("start");
    await toolGate.entered;
    agent.steer("cancelled interrupt");
    const interrupt = agent.interruptQueuedSteeringAsync();
    agent.cancel();
    toolGate.release();

    await expect(interrupt).resolves.toEqual({ status: "inactive" });
    await run;
    expect(hookCalls).toBe(0);
    expect(agent.getQueuedSteeringIds()).toEqual([]);
  });

  it("settles an awaited interrupt when manual abort wins before the stable boundary", async () => {
    const transformGate = gate();
    let hookCalls = 0;
    const agent = createAgent({
      model: fakeModel(),
      prepareFullModelView: async (messages) => {
        await transformGate.hold();
        return [...messages];
      },
      beforeSteeringDelivery: () => {
        hookCalls += 1;
      },
    });

    const run = agent.prompt("start");
    await transformGate.entered;
    const steeringId = agent.steer("retained after manual abort");
    const interrupt = agent.interruptQueuedSteeringAsync();
    agent.abort();

    await expect(interrupt).resolves.toEqual({ status: "inactive" });
    transformGate.release();
    await run;

    expect(hookCalls).toBe(0);
    expect(agent.getQueuedSteeringIds()).toEqual([steeringId]);
  });

  it("records provider-delivered steering once without replaying it at a boundary", async () => {
    const model = mockModel(textStream("text-1", "done"));
    let steeringId = "";
    const agent = createAgent({
      model,
      canonicalModelCallPreflight: () => {
        expect(agent.acknowledgeSteeringDelivery(steeringId)).toBe(true);
      },
    });
    steeringId = agent.steer("change direction");

    await agent.prompt("start");

    expect(model.doStreamCalls).toHaveLength(1);
    expect(agent.getQueuedSteeringIds()).toEqual([]);
    expect(agent.state.messages).toEqual([
      { role: "user", content: "start" },
      { role: "user", content: "change direction" },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ]);
  });

  it("keeps delivered steering but drops queued steering when a run is cancelled", async () => {
    const responseReady = deferred();
    const model = mockModel(async () => {
      await responseReady.promise;
      return textStream("text-1", "done");
    });
    const agent = createAgent({ model });
    agent.setSteeringMode("all");
    const running = agent.prompt("start");
    while (!agent.state.isStreaming) await Promise.resolve();

    const delivered = agent.steer("use typescript");
    agent.steer("never sent");
    // Only the first message reached the model, so only it belongs in the
    // transcript once the run is cancelled.
    expect(agent.acknowledgeSteeringDelivery(delivered)).toBe(true);
    agent.cancel();
    responseReady.resolve();
    await running;

    expect(agent.state.messages).toEqual([
      { role: "user", content: "start" },
      { role: "user", content: "use typescript" },
    ]);
    expect(agent.getQueuedSteeringIds()).toEqual([]);
  });

  it("returns stable steering IDs and interrupts with every queued message exactly once", async () => {
    const model = mockModel(textStream("text-1", "done"));
    const firstTransformGate = gate();
    const modelInputs: Array<readonly ModelMessage[]> = [];
    let transformCount = 0;
    const agent = createAgent({
      model,
      canonicalModelCallPreflight: async (messages) => {
        modelInputs.push(messages);
        transformCount += 1;
        if (transformCount === 1) {
          await firstTransformGate.hold();
        }
      },
    });

    const run = agent.prompt("start");
    await firstTransformGate.entered;

    await expect(agent.interruptQueuedSteeringAsync()).resolves.toEqual({ status: "empty" });
    agent.followUp("queued follow-up");
    const firstId = agent.steer("first steering");
    const secondId = agent.steer("second steering");
    expect(firstId).toBe("steering-1");
    expect(secondId).toBe("steering-2");

    const interrupt = agent.interruptQueuedSteeringAsync();
    await expect(agent.interruptQueuedSteeringAsync()).resolves.toEqual({ status: "inactive" });

    firstTransformGate.release();
    await expect(interrupt).resolves.toEqual({
      status: "interrupted",
      steeringIds: [firstId, secondId],
    });
    await run;
    expect(agent.getQueuedSteeringIds()).toEqual([]);

    expect(modelInputs).toHaveLength(2);
    expect(modelInputs[1]).toEqual([
      { role: "user", content: "start" },
      { role: "user", content: "queued follow-up\n\nfirst steering" },
      { role: "user", content: "second steering" },
    ]);
    expect(agent.state.messages).toEqual([
      { role: "user", content: "start" },
      { role: "user", content: "queued follow-up\n\nfirst steering" },
      { role: "user", content: "second steering" },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ]);
  });

  it("cancels without a message, rewinds, clears queues, and does not leak into a later prompt", async () => {
    const model = mockModel([
      toolCallStream("cancelled-call", "lookup"),
      textStream("text-later", "later response"),
    ]);
    const modelInputs: Array<readonly ModelMessage[]> = [];
    const cancelResets: Array<{ messages: ModelMessage[]; droppedMessageCount: number }> = [];
    let cancelled = false;
    let toolExecutions = 0;
    const agent = createAgent({
      model,
      tools: {
        lookup: noInputTool(() => {
          toolExecutions += 1;
          return "unexpected";
        }),
      },
      canonicalModelCallPreflight: (messages) => {
        modelInputs.push(messages);
      },
    });
    agent.subscribe((event) => {
      if (event.type === "turn_end" && !cancelled) {
        cancelled = true;
        agent.steer("must be cleared");
        agent.followUp("also must be cleared");
        agent.cancel();
      }
      if (event.type === "messages_reset" && event.reason === "cancel") {
        cancelResets.push({
          messages: event.messages,
          droppedMessageCount: event.droppedMessageCount,
        });
      }
    });

    await agent.prompt("original prompt");

    const interrupted = interruptedCall("original prompt", "cancelled-call", "lookup");
    expect(toolExecutions).toBe(0);
    expect(cancelResets).toEqual([
      {
        messages: interrupted,
        droppedMessageCount: 1,
      },
    ]);
    expect(agent.state.messages).toEqual(interrupted);

    await agent.prompt("later prompt");

    expect(modelInputs).toEqual([
      [{ role: "user", content: "original prompt" }],
      [...interrupted, { role: "user", content: "later prompt" }],
    ]);
    expect(agent.state.messages).toEqual([
      ...interrupted,
      { role: "user", content: "later prompt" },
      {
        role: "assistant",
        content: [{ type: "text", text: "later response" }],
      },
    ]);
  });

  it("prepares full budget context before selecting and independently preparing a replacement-runtime suffix", async () => {
    const order: string[] = [];
    const originalModel = mockModel(async () => {
      throw new Error("original runtime must not be invoked");
    });
    const replacementModel = new MockLanguageModelV4({
      provider: "test.mock",
      doStream: async () => {
        order.push("model");
        return textStream("replacement", "replacement response");
      },
    });
    let overlayRevision = 0;
    const budgetInputs: Array<{ messages: ModelMessage[]; canonicalStartIndex?: number }> = [];
    const payloadInputs: ModelMessage[][] = [];
    const canonicalBefore: ModelMessage[] = [
      { role: "user", content: "old request" },
      { role: "assistant", content: "old response" },
    ];
    const agent = createAgent({
      model: originalModel,
      modelSpecifier: "test/original",
      messages: canonicalBefore,
      prepareFullBudgetView: (messages, context) => {
        budgetInputs.push({
          messages: [...messages],
          canonicalStartIndex: context.canonicalStartIndex,
        });
        order.push("prepare-budget");
        return messages.map((message) =>
          message.role === "user" && typeof message.content === "string"
            ? { ...message, content: `${message.content} [budget]` }
            : message,
        );
      },
      prepareFullModelView: (messages) => {
        payloadInputs.push([...messages]);
        order.push("prepare-suffix");
        return messages.map((message) =>
          message.role === "user" && typeof message.content === "string"
            ? { ...message, content: `${message.content} [prepared]` }
            : message,
        );
      },
      buildEphemeralOverlay: () => {
        overlayRevision += 1;
        order.push(`overlay-${overlayRevision}`);
        return [{ role: "user", content: `overlay-${overlayRevision}` }];
      },
      prepareModelCall: ({ canonicalMessages, fullBudgetView }) => {
        order.push("seam");
        expect(canonicalMessages).toEqual([...canonicalBefore, { role: "user", content: "new" }]);
        expect(JSON.stringify(fullBudgetView)).toContain("old request [budget]");
        expect(JSON.stringify(fullBudgetView)).toContain("overlay-1");
        return {
          runtime: {
            model: replacementModel,
            modelSpecifier: "test/replacement",
            executionMode: "provider-tools",
          },
          payload: { mode: "suffix", startIndex: 2 },
        };
      },
      decorateRequestPayload: (payload) => {
        order.push("decorate");
        const last = payload.at(-1);
        if (last?.role !== "user") throw new Error("expected overlay user message");
        return [
          ...payload.slice(0, -1),
          { ...last, providerOptions: { test: { decorated: true } } },
        ];
      },
    });

    await agent.prompt("new");

    expect(order).toEqual([
      "prepare-budget",
      "overlay-1",
      "seam",
      "prepare-suffix",
      "overlay-2",
      "decorate",
      "model",
    ]);
    expect(budgetInputs).toEqual([
      {
        messages: [...canonicalBefore, { role: "user", content: "new" }],
        canonicalStartIndex: 0,
      },
    ]);
    expect(payloadInputs).toEqual([[{ role: "user", content: "new" }]]);
    expect(originalModel.doStreamCalls).toHaveLength(0);
    expect(replacementModel.doStreamCalls).toHaveLength(1);
    expect(JSON.stringify(replacementModel.doStreamCalls[0]?.prompt)).not.toContain("old request");
    expect(JSON.stringify(replacementModel.doStreamCalls[0]?.prompt)).toContain("overlay-2");
    expect(replacementModel.doStreamCalls[0]?.prompt.at(-1)?.providerOptions).toEqual({
      test: { decorated: true },
    });
    expect(JSON.stringify(agent.state.messages)).not.toContain("overlay-");
    expect(JSON.stringify(agent.state.messages)).not.toContain("decorated");
  });

  it("re-enters model-call preparation from unchanged canonical history on a safe Agent retry", async () => {
    const firstError = retryableApiCallError();
    const firstModel = mockModel(async () => {
      throw firstError;
    });
    const replacementModel = mockModel(async () =>
      textStream("replacement", "replacement response"),
    );
    const canonicalBefore: ModelMessage[] = [
      { role: "user", content: "old request" },
      { role: "assistant", content: "old response" },
    ];
    const preparedCanonicalHistory: ModelMessage[][] = [];
    const fullBudgetViews: ModelMessage[][] = [];
    let preparations = 0;
    const agent = createAgent({
      model: firstModel,
      modelSpecifier: "test/first",
      streamTextMaxRetries: 0,
      messages: canonicalBefore,
      prepareFullModelView: (messages) =>
        messages.map((message) =>
          message.role === "user" && typeof message.content === "string"
            ? { ...message, content: `${message.content} [prepared]` }
            : message,
        ),
      buildEphemeralOverlay: () => [{ role: "user", content: "full-budget-overlay" }],
      prepareModelCall: ({ canonicalMessages, fullBudgetView, runtime, payload }) => {
        preparations += 1;
        preparedCanonicalHistory.push([...canonicalMessages]);
        fullBudgetViews.push([...fullBudgetView]);
        if (preparations === 1) return { runtime, payload };
        return {
          runtime: {
            model: replacementModel,
            modelSpecifier: "test/replacement",
            executionMode: "provider-tools",
          },
          payload: { mode: "suffix", startIndex: 2 },
        };
      },
      turnErrorHandler: (error, context) => {
        expect(error).toBe(firstError);
        expect(context.retrySafety).toEqual({ canRetry: true });
        return "retry";
      },
    });

    await agent.prompt("new request");

    const expectedCanonical: ModelMessage[] = [
      ...canonicalBefore,
      { role: "user", content: "new request" },
    ];
    expect(preparedCanonicalHistory).toEqual([expectedCanonical, expectedCanonical]);
    expect(fullBudgetViews).toHaveLength(2);
    for (const fullBudgetView of fullBudgetViews) {
      expect(JSON.stringify(fullBudgetView)).toContain("old request [prepared]");
      expect(JSON.stringify(fullBudgetView)).toContain("old response");
      expect(JSON.stringify(fullBudgetView)).toContain("new request [prepared]");
      expect(JSON.stringify(fullBudgetView)).toContain("full-budget-overlay");
    }
    expect(firstModel.doStreamCalls).toHaveLength(1);
    expect(replacementModel.doStreamCalls).toHaveLength(1);
    expect(JSON.stringify(replacementModel.doStreamCalls[0]?.prompt)).not.toContain("old request");
    expect(JSON.stringify(replacementModel.doStreamCalls[0]?.prompt)).toContain("new request");
    expect(agent.state.messages).toEqual([
      ...expectedCanonical,
      {
        role: "assistant",
        content: [{ type: "text", text: "replacement response" }],
      },
    ]);
  });

  it("reports whether a turn error came from setup, transformation, or the model call", async () => {
    const phases: Array<string | undefined> = [];
    const handler = (_error: unknown, context: { phase?: string }) => {
      phases.push(context.phase);
      return "fail" as const;
    };
    const beforeStepError = new Error("before step failed");
    const beforeStepAgent = createAgent({
      model: fakeModel(),
      beforeStep: () => {
        throw beforeStepError;
      },
      turnErrorHandler: handler,
    });
    await expect(beforeStepAgent.prompt("before step")).rejects.toBe(beforeStepError);

    const transformError = new Error("transform failed");
    const transformAgent = createAgent({
      model: fakeModel(),
      prepareFullModelView: () => {
        throw transformError;
      },
      turnErrorHandler: handler,
    });
    await expect(transformAgent.prompt("transform")).rejects.toBe(transformError);

    const modelError = new Error("model failed");
    const modelAgent = createAgent({
      model: mockModel(streamOf({ type: "error", error: modelError })),
      turnErrorHandler: handler,
    });
    await expect(modelAgent.prompt("model")).rejects.toBe(modelError);

    expect(phases).toEqual(["before-step", "transform-messages", "model-call"]);
  });

  it("lets cancellation win while the turn error handler is awaited", async () => {
    for (const decision of ["fail", "retry"] as const) {
      const handlerEntered = deferred();
      const releaseHandler = deferred();
      const originalError = new Error(`original ${decision} error`);
      const cancelAbortEvents: string[] = [];
      const cancelResetEvents: string[] = [];
      const agent = createAgent({
        model: fakeModel(),
        prepareFullModelView: () => {
          throw originalError;
        },
        turnErrorHandler: async () => {
          handlerEntered.resolve();
          await releaseHandler.promise;
          return decision;
        },
      });
      agent.subscribe((event) => {
        if (event.type === "turn_abort" && event.reason === "cancel") {
          cancelAbortEvents.push(event.reason);
        }
        if (event.type === "messages_reset" && event.reason === "cancel") {
          cancelResetEvents.push(event.reason);
        }
      });

      const run = agent.prompt(`${decision} prompt`);
      await handlerEntered.promise;
      agent.steer("must be cleared");
      agent.followUp("also must be cleared");
      agent.cancel();
      releaseHandler.resolve();
      await run;

      expect(cancelAbortEvents).toEqual(["cancel"]);
      expect(cancelResetEvents).toEqual(["cancel"]);
      expect(agent.state.error).toBeUndefined();
      expect(agent.state.messages).toEqual([{ role: "user", content: `${decision} prompt` }]);
      expect(agent.getQueuedSteeringIds()).toEqual([]);
      expect(agent.getQueuedFollowUpIds()).toEqual([]);
    }
  });

  it("preserves a manual abort when the awaited turn error handler rejects", async () => {
    const handlerEntered = deferred();
    const handlerAborted = deferred();
    const terminalEvents: string[] = [];
    const agent = createAgent({
      model: fakeModel(),
      prepareFullModelView: () => {
        throw new Error("transient model error");
      },
      turnErrorHandler: async (_error, context) => {
        handlerEntered.resolve();
        if (context.abortSignal?.aborted) return "fail" as const;
        await new Promise<void>((resolve) => {
          context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        handlerAborted.resolve();
        throw new Error("handler aborted");
      },
    });
    agent.subscribe((event) => {
      if (event.type === "turn_abort") {
        terminalEvents.push(`${event.type}:${event.reason}`);
      } else if (event.type === "agent_end") {
        terminalEvents.push(event.type);
      }
    });

    const run = agent.prompt("abort during backoff");
    await handlerEntered.promise;
    agent.abort();
    await handlerAborted.promise;
    await run;

    expect(terminalEvents).toEqual(["turn_abort:manual", "agent_end"]);
    expect(agent.state.error).toBeUndefined();
    expect(agent.state.messages).toEqual([{ role: "user", content: "abort during backoff" }]);
  });

  it("lets cancellation win when the awaited turn error handler rejects", async () => {
    const handlerGate = gate();
    const agent = createAgent({
      model: fakeModel(),
      prepareFullModelView: () => {
        throw new Error("original turn error");
      },
      turnErrorHandler: async () => {
        await handlerGate.hold();
        throw new Error("handler rejection");
      },
    });
    const terminalEvents = recordRunEnd(agent);

    const run = agent.prompt("cancel rejected handler");
    await handlerGate.entered;
    agent.cancel();
    handlerGate.release();
    await run;

    expect(terminalEvents).toEqual(["turn_abort:cancel", "messages_reset:cancel", "agent_end"]);
    expect(agent.state.error).toBeUndefined();
    expect(agent.state.messages).toEqual([{ role: "user", content: "cancel rejected handler" }]);
  });

  it("preserves turn error handler rejection when cancellation was not requested", async () => {
    const handlerError = new Error("handler rejection");
    const agent = createAgent({
      model: fakeModel(),
      prepareFullModelView: () => {
        throw new Error("original turn error");
      },
      turnErrorHandler: async () => {
        throw handlerError;
      },
    });

    await expect(agent.prompt("fail normally")).rejects.toBe(handlerError);
    expect(agent.state.error).toBe(handlerError.message);
  });

  it("replays a failed model turn after partial output without committing the failed draft", async () => {
    const streamError = new Error("WebSocket closed before a terminal response event");
    const model = mockModel([
      streamOf(
        { type: "text-start", id: "partial" },
        { type: "text-delta", id: "partial", delta: "partial answer" },
        { type: "error", error: streamError },
      ),
      textStream("recovered", "recovered answer"),
    ]);
    const retries: boolean[] = [];
    const agent = createAgent({
      model,
      turnErrorHandler: (_error, context) => (context.retrySafety.canRetry ? "retry" : "fail"),
    });
    agent.subscribe((event) => {
      if (event.type === "turn_retry") retries.push(event.hadPartialOutput);
    });

    await agent.prompt("answer once");

    expect(model.doStreamCalls).toHaveLength(2);
    expect(model.doStreamCalls[1]?.prompt).toEqual(model.doStreamCalls[0]?.prompt);
    expect(retries).toEqual([true]);
    expect(agent.state.messages).toEqual([
      { role: "user", content: "answer once" },
      { role: "assistant", content: [{ type: "text", text: "recovered answer" }] },
    ]);
  });

  it("does not replay after provider-executed tool activity", async () => {
    const agent = await searchWithoutReplay(
      providerToolCallPart("provider-call", "provider_search", "{}"),
    );
    expect(agent.state.messages).toEqual([{ role: "user", content: "search" }]);
  });

  it("does not replay when external tool execution precedes provider tool stream activity", async () => {
    const streamError = new Error("Provider failed before reporting external tool activity");
    let executions = 0;
    const retryReasons: string[] = [];
    const model = mockModel(async () => {
      await agent.executeExternalToolCall({
        toolCallId: "external-call",
        toolName: "external_tool",
        input: {},
      });
      return streamOf({ type: "error", error: streamError });
    });
    const agent = createAgent({
      model,
      tools: {
        external_tool: noInputTool(() => {
          executions += 1;
          return "result";
        }),
      },
      turnErrorHandler: async (_error, context) => {
        if (!context.retrySafety.canRetry) retryReasons.push(context.retrySafety.reason);
        return "retry" as const;
      },
    });

    await expect(agent.prompt("run external tool")).rejects.toBe(streamError);

    expect(model.doStreamCalls).toHaveLength(1);
    expect(executions).toBe(1);
    expect(retryReasons).toEqual(["provider-executed-tool"]);
  });

  it("resets the external tool latch for a newly started model attempt", async () => {
    const streamError = new Error("New attempt failed without external tool activity");
    let calls = 0;
    let executions = 0;
    const retrySafety: boolean[] = [];
    const model = mockModel(async () => {
      calls += 1;
      if (calls === 1) {
        await agent.executeExternalToolCall({
          toolCallId: "external-call",
          toolName: "external_tool",
          input: {},
        });
        return textStream("first-answer", "first");
      }
      if (calls === 2) {
        return streamOf({ type: "error", error: streamError });
      }
      return textStream("second-answer", "second");
    });
    const agent = createAgent({
      model,
      tools: {
        external_tool: noInputTool(() => {
          executions += 1;
          return "result";
        }),
      },
      turnErrorHandler: (_error, context) => {
        retrySafety.push(context.retrySafety.canRetry);
        return context.retrySafety.canRetry ? "retry" : "fail";
      },
    });

    await agent.prompt("first attempt");
    await agent.prompt("second attempt");

    expect(model.doStreamCalls).toHaveLength(3);
    expect(executions).toBe(1);
    expect(retrySafety).toEqual([true]);
  });

  it("clears prior external tool activity before the next attempt prepares", async () => {
    const preparationError = new Error("Next attempt preparation failed");
    let executions = 0;
    let failPreparation = false;
    const retrySafety: boolean[] = [];
    const model = mockModel(async () => {
      if (model.doStreamCalls.length === 1) {
        await agent.executeExternalToolCall({
          toolCallId: "external-call",
          toolName: "external_tool",
          input: {},
        });
        return textStream("first-answer", "first");
      }
      return textStream("second-answer", "second");
    });
    const agent = createAgent({
      model,
      tools: {
        external_tool: noInputTool(() => {
          executions += 1;
          return "result";
        }),
      },
      prepareFullModelView: (messages) => {
        if (failPreparation) {
          failPreparation = false;
          throw preparationError;
        }
        return [...messages];
      },
      turnErrorHandler: (error, context) => {
        if (error === preparationError) retrySafety.push(context.retrySafety.canRetry);
        return context.retrySafety.canRetry ? "retry" : "fail";
      },
    });

    await agent.prompt("first attempt");
    failPreparation = true;
    await agent.prompt("second attempt");

    expect(executions).toBe(1);
    expect(retrySafety).toEqual([true]);
    expect(model.doStreamCalls).toHaveLength(2);
  });

  it("does not replay after a provider-executed tool result", async () => {
    const agent = await searchWithoutReplay(
      providerToolCallPart("provider-call", "provider_search", "{}"),
      providerToolResultPart("provider-call", "provider_search", {}, "result"),
    );
    expect(agent.getRecoverableMessages()).toEqual([
      { role: "user", content: "search" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "provider-call",
            toolName: "provider_search",
            input: {},
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: "provider-call",
            toolName: "provider_search",
            output: { type: "text", value: "result" },
          },
        ],
      },
    ]);
  });

  it("rewinds cancellation to the last completed streamed content block", async () => {
    const model = mockModel(
      streamOf(
        providerToolCallPart("completed-call", "provider_search", "{}"),
        providerToolResultPart("completed-call", "provider_search", {}, "result"),
        ...textParts("completed-text", "kept text"),
        { type: "reasoning-start", id: "discarded-reasoning" },
        { type: "reasoning-delta", id: "discarded-reasoning", delta: "discard me" },
        { type: "reasoning-end", id: "discarded-reasoning" },
        finish("stop"),
      ),
    );
    const agent = createAgent({ model });
    let cancelled = false;
    agent.subscribe((event) => {
      if (
        !cancelled &&
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "thinking_delta" &&
        event.assistantMessageEvent.id === "discarded-reasoning"
      ) {
        cancelled = true;
        agent.cancel();
      }
    });

    await agent.prompt("start");

    expect(agent.state.messages).toEqual([
      { role: "user", content: "start" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "completed-call",
            toolName: "provider_search",
            input: {},
            providerExecuted: true,
          },
          {
            type: "tool-result",
            toolCallId: "completed-call",
            toolName: "provider_search",
            output: { type: "text", value: "result" },
          },
          { type: "text", text: "kept text" },
        ],
      },
    ]);
    expect(JSON.stringify(agent.state.messages)).not.toContain("discard me");
  });

  it("drops open text while retaining completed reasoning", async () => {
    const model = mockModel(
      streamOf(
        { type: "reasoning-start", id: "completed-reasoning" },
        { type: "reasoning-delta", id: "completed-reasoning", delta: "kept reasoning" },
        { type: "reasoning-end", id: "completed-reasoning" },
        ...textParts("discarded-text", "discard me"),
        finish("stop"),
      ),
    );
    const agent = createAgent({ model });
    agent.subscribe((event) => {
      if (
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "text_delta" &&
        event.assistantMessageEvent.id === "discarded-text"
      ) {
        agent.cancel();
      }
    });

    await agent.prompt("start");

    expect(agent.state.messages).toEqual([
      { role: "user", content: "start" },
      { role: "assistant", content: [{ type: "reasoning", text: "kept reasoning" }] },
    ]);
  });

  it("drops an unresolved provider tool while retaining the preceding text", async () => {
    const model = mockModel(
      streamOf(
        ...textParts("completed-text", "kept text"),
        providerToolCallPart("discarded-call", "provider_search", "{}"),
        finish("stop"),
      ),
    );
    const agent = createAgent({ model });
    agent.subscribe((event) => {
      if (
        event.type === "message_end" &&
        event.message.role === "assistant" &&
        Array.isArray(event.message.content) &&
        event.message.content.some(
          (part) => part.type === "tool-call" && part.toolCallId === "discarded-call",
        )
      ) {
        agent.cancel();
      }
    });

    await agent.prompt("start");

    expect(agent.state.messages).toEqual([
      { role: "user", content: "start" },
      { role: "assistant", content: [{ type: "text", text: "kept text" }] },
    ]);
  });

  it("tells the model about a cancelled local tool call", async () => {
    const model = mockModel(
      streamOf(
        ...textParts("completed-text", "kept text"),
        toolCallPart("cancelled-local-call", "lookup"),
        finish("tool-calls"),
      ),
    );
    const agent = createAgent({
      model,
      tools: {
        lookup: noInputTool(() => "unexpected"),
      },
    });
    agent.subscribe((event) => {
      if (event.type === "tool_execution_start" && event.toolCallId === "cancelled-local-call") {
        agent.cancel();
      }
    });

    await agent.prompt("start");

    expect(agent.state.messages).toEqual([
      { role: "user", content: "start" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "kept text" },
          { type: "tool-call", toolCallId: "cancelled-local-call", toolName: "lookup", input: {} },
        ],
      },
      interruptedResult("cancelled-local-call", "lookup"),
    ]);
  });

  it("keeps an inline tool pair when a later local tool is cancelled", async () => {
    const model = mockModel(
      streamOf(
        providerToolCallPart("completed-inline", "provider_search", "{}"),
        providerToolResultPart("completed-inline", "provider_search", {}, "inline result"),
        toolCallPart("cancelled-local", "lookup"),
        finish("tool-calls"),
      ),
    );
    const agent = createAgent({
      model,
      tools: {
        lookup: noInputTool(() => "unexpected"),
      },
    });
    agent.subscribe((event) => {
      if (event.type === "tool_execution_start" && event.toolCallId === "cancelled-local") {
        agent.cancel();
      }
    });

    await agent.prompt("start");

    expect(JSON.stringify(agent.state.messages)).toContain("completed-inline");
    expect(JSON.stringify(agent.state.messages)).toContain("inline result");
    expect(agent.state.messages.at(-1)).toEqual(interruptedResult("cancelled-local", "lookup"));
  });

  it("normalizes an inline provider tool result and continues the completed exchange", async () => {
    const model = mockModel([
      streamOf(
        providerToolCallPart("provider-call", "mcp__lilac__read", '{"path":"README.md"}'),
        providerToolResultPart(
          "provider-call",
          "mcp__lilac__read",
          { path: "README.md" },
          "raw result",
        ),
        finish("tool-calls"),
      ),
      textStream("answer", "done"),
    ]);
    const normalized: string[] = [];
    const agent = createAgent({
      model,
      sendToolsToModel: false,
      normalizeToolResultOutput: (_output, context) => {
        normalized.push(context.toolName);
        return { type: "text", value: "normalized result" };
      },
    });

    await agent.prompt("read");

    expect(model.doStreamCalls).toHaveLength(2);
    expect(normalized).toEqual(["mcp__lilac__read"]);
    expect(agent.state.messages).toHaveLength(3);
    const normalizedExchange = {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "provider-call", providerExecuted: true },
        {
          type: "tool-result",
          toolCallId: "provider-call",
          output: { type: "text", value: "normalized result" },
        },
      ],
    };
    expect(model.doStreamCalls[1]?.prompt.at(-1)).toMatchObject(normalizedExchange);
    expect(agent.state.messages[1]).toMatchObject(normalizedExchange);
    expect(agent.state.messages.at(-1)).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "done" }],
    });
  });

  it("replays a local tool draft and executes only the completed retry", async () => {
    const streamError = new Error("WebSocket closed before a terminal response event");
    const model = mockModel([
      streamOf(toolCallPart("draft-call", "lookup"), { type: "error", error: streamError }),
      toolCallStream("completed-call", "lookup"),
      textStream("answer", "done"),
    ]);
    let executions = 0;
    const abandonedToolCalls: string[][] = [];
    const retriesWithPartialOutput: boolean[] = [];
    const agent = createAgent({
      model,
      tools: {
        lookup: noInputTool(() => {
          executions += 1;
          return "result";
        }),
      },
      turnErrorHandler: (_error, context) => (context.retrySafety.canRetry ? "retry" : "fail"),
    });
    agent.subscribe((event) => {
      if (event.type === "turn_retry") {
        abandonedToolCalls.push(event.abandonedToolCallIds);
        retriesWithPartialOutput.push(event.hadPartialOutput);
      }
    });

    await agent.prompt("look it up");

    expect(model.doStreamCalls).toHaveLength(3);
    expect(executions).toBe(1);
    expect(abandonedToolCalls).toEqual([["draft-call"]]);
    expect(retriesWithPartialOutput).toEqual([true]);
    expect(JSON.stringify(agent.state.messages)).not.toContain("draft-call");
    expect(JSON.stringify(agent.state.messages)).toContain("completed-call");
  });

  it("does not replay errors after the model turn commits", async () => {
    const boundaryError = new Error("boundary network timeout");
    const model = mockModel(textStream("answer", "committed"));
    const retryReasons: string[] = [];
    const errorPhases: Array<string | undefined> = [];
    const agent = createAgent({
      model,
      turnBoundaryHandler: () => {
        throw boundaryError;
      },
      turnErrorHandler: async (_error, context) => {
        errorPhases.push(context.phase);
        if (!context.retrySafety.canRetry) retryReasons.push(context.retrySafety.reason);
        return "retry" as const;
      },
    });

    await expect(agent.prompt("finish")).rejects.toBe(boundaryError);

    expect(model.doStreamCalls).toHaveLength(1);
    expect(retryReasons).toEqual(["post-model-phase"]);
    expect(errorPhases).toEqual(["post-model"]);
    expect(agent.state.messages.at(-1)).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "committed" }],
    });
  });

  it("stops before execution when cancellation is requested by a tool start subscriber", async () => {
    const model = mockModel(toolCallStream("cancel-at-start", "lookup"));
    let executions = 0;
    let normalizations = 0;
    const agent = createAgent({
      model,
      tools: {
        lookup: noInputTool(() => {
          executions += 1;
          return "unexpected";
        }),
      },
      normalizeToolResultOutput: (output) => {
        normalizations += 1;
        return output;
      },
    });
    const terminalEvents = recordRunEnd(agent);
    agent.subscribe((event) => {
      if (event.type !== "tool_execution_start") return;
      terminalEvents.push(event.type);
      agent.cancel();
    });

    await agent.prompt("cancel tool at start");

    expect(executions).toBe(0);
    expect(normalizations).toBe(0);
    expect(terminalEvents).toEqual([
      "tool_execution_start",
      "turn_abort:cancel",
      "messages_reset:cancel",
      "agent_end",
    ]);
    expect(agent.state.messages).toEqual(
      interruptedCall("cancel tool at start", "cancel-at-start", "lookup"),
    );
  });

  it("closes a streaming tool iterator when cancellation interrupts its output", async () => {
    const model = mockModel(toolCallStream("cancel-streaming-tool", "streaming"));
    let cleanedUp = false;
    const agent = createAgent({
      model,
      tools: {
        streaming: noInputTool(async function* () {
          try {
            yield "first";
            yield "unexpected";
          } finally {
            cleanedUp = true;
          }
        }),
      },
    });
    agent.subscribe((event) => {
      if (event.type === "tool_execution_update") agent.cancel();
    });

    await agent.prompt("cancel streaming tool");

    expect(cleanedUp).toBe(true);
    expect(agent.state.messages).toEqual(
      interruptedCall("cancel streaming tool", "cancel-streaming-tool", "streaming"),
    );
  });

  it("keeps completed siblings when a parallel tool batch is cancelled", async () => {
    const model = mockModel(
      streamOf(
        ...textParts("prefix", "kept prefix"),
        toolCallPart("completed", "fast"),
        toolCallPart("cancelled", "slow"),
        finish("tool-calls"),
      ),
    );
    const agent = createAgent({
      model,
      tools: {
        fast: noInputTool(() => "fast result"),
        slow: noInputTool((_input, { abortSignal }) => rejectOnAbort(abortSignal, "cancelled")),
      },
    });
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end" && event.toolCallId === "completed") agent.cancel();
    });

    await agent.prompt("start");

    expect(JSON.stringify(agent.state.messages)).toContain("kept prefix");
    expect(JSON.stringify(agent.state.messages)).toContain("fast result");
    expect(agent.state.messages.at(-1)).toEqual(interruptedResult("cancelled", "slow"));
  });
});

describe("AiSdkPiAgent idle recovery", () => {
  it("rolls back an active model draft before retrying", async () => {
    const model = mockModel([
      textStream("partial", "discarded partial"),
      textStream("recovered", "recovered answer"),
    ]);
    let recovery: Promise<IdleRecoveryResult> | null = null;
    const agent = createAgent({ model });
    agent.subscribe((event) => {
      if (
        recovery === null &&
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "text_end"
      ) {
        recovery = agent.requestIdleRecovery(new Error("model idle"), () => "retry");
      }
    });

    await agent.prompt("start");

    expect(recovery).not.toBeNull();
    await expect(recovery!).resolves.toEqual({ status: "retried" });
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain("discarded partial");
    expect(agent.state.messages).toEqual([
      { role: "user", content: "start" },
      { role: "assistant", content: [{ type: "text", text: "recovered answer" }] },
    ]);
  });

  it("settles tools, rewinds completed parallel work, and retries in event order", async () => {
    const model = mockModel([
      streamOf(
        toolCallPart("completed", "fast"),
        toolCallPart("incomplete", "slow"),
        finish("tool-calls"),
      ),
      textStream("recovered", "recovered answer"),
    ]);
    const idleError = new Error("agent idle timeout");
    const order: string[] = [];
    let recoveryPromise: Promise<IdleRecoveryResult> | null = null;
    let overlappingPromise: Promise<IdleRecoveryResult> | null = null;
    const agent = createAgent({
      model,
      tools: {
        fast: noInputTool(() => "fast result"),
        slow: noInputTool((_input, { abortSignal }) =>
          rejectOnAbort(abortSignal, "recovery", () => order.push("slow-settled")),
        ),
      },
    });
    let turnStarts = 0;
    agent.subscribe((event) => {
      if (event.type === "turn_start") {
        turnStarts += 1;
        order.push(`turn-start-${turnStarts}`);
      }
      if (event.type === "tool_execution_end" && event.toolCallId === "completed") {
        order.push("fast-completed");
        recoveryPromise = agent.requestIdleRecovery(idleError, async (error, context) => {
          expect(error).toBe(idleError);
          expect(context.abortSignal.aborted).toBe(false);
          order.push("decision");
          return "retry" as const;
        });
        overlappingPromise = agent.requestIdleRecovery(idleError, () => "retry");
        void overlappingPromise.catch(() => undefined);
      }
      if (event.type === "turn_abort" && event.reason === "recovery") {
        order.push("turn-abort-recovery");
      }
      if (event.type === "messages_reset" && event.reason === "recovery") {
        order.push("messages-reset-recovery");
      }
    });

    await agent.prompt("run both");

    expect(recoveryPromise).not.toBeNull();
    await expect(recoveryPromise!).resolves.toEqual({ status: "retried" });
    expect(overlappingPromise).not.toBeNull();
    await expect(overlappingPromise!).rejects.toThrow("Idle recovery already pending");
    expect(order).toEqual([
      "turn-start-1",
      "fast-completed",
      "slow-settled",
      "turn-abort-recovery",
      "messages-reset-recovery",
      "decision",
      "turn-start-2",
    ]);
    const replay = JSON.stringify(model.doStreamCalls[1]?.prompt);
    expect(replay).toContain("completed");
    expect(replay).toContain("fast result");
    expect(agent.state.messages.at(-2)).toEqual(interruptedResult("incomplete", "slow"));
    expect(replay).toContain("incomplete");
  });

  it("rewinds before refusal and fails the run with the original error", async () => {
    const preparationGate = gate();
    const idleError = new Error("idle watchdog exhausted");
    let preparationCalls = 0;
    const agent = createAgent({
      model: fakeModel(),
      canonicalModelCallPreflight: async () => {
        preparationCalls += 1;
        if (preparationCalls === 1) {
          await preparationGate.hold();
        }
      },
    });
    const events = recordRunEnd(agent);

    const run = agent.prompt("refuse recovery");
    void run.catch(() => undefined);
    await preparationGate.entered;
    const recovery = agent.requestIdleRecovery(idleError, () => "fail");
    preparationGate.release();

    await expect(recovery).resolves.toEqual({ status: "failed" });
    await expect(run).rejects.toBe(idleError);
    expect(events).toEqual(["turn_abort:recovery", "messages_reset:recovery", "agent_end"]);
    expect(agent.state.error).toBe(idleError.message);
    expect(agent.state.messages).toEqual([{ role: "user", content: "refuse recovery" }]);
  });

  it("lets cancellation supersede recovery before the retry decision", async () => {
    const preparationGate = gate();
    let decisionCalls = 0;
    const agent = createAgent({
      model: fakeModel(),
      canonicalModelCallPreflight: async () => {
        await preparationGate.hold();
      },
    });
    const events = recordRunEnd(agent);

    const run = agent.prompt("cancel recovery");
    await preparationGate.entered;
    const recovery = agent.requestIdleRecovery(new Error("idle"), () => {
      decisionCalls += 1;
      return "retry";
    });
    agent.cancel();
    preparationGate.release();

    await run;
    await expect(recovery).resolves.toEqual({ status: "superseded", reason: "cancel" });
    expect(decisionCalls).toBe(0);
    expect(events).toEqual(["turn_abort:cancel", "messages_reset:cancel", "agent_end"]);
    expect(agent.state.error).toBeUndefined();
  });
});

describe("AiSdkPiAgent turn boundaries", () => {
  it("injects boundary messages after tool results and before the next model turn", async () => {
    const model = mockModel([toolCallStream("lookup-1", "lookup"), textStream("text-1", "done")]);
    const sequence: string[] = [];
    const modelInputs: Array<readonly ModelMessage[]> = [];
    let boundaryCount = 0;
    const agent = createAgent({
      model,
      tools: {
        lookup: tool({
          description: "lookup",
          inputSchema: jsonSchema({ type: "object", additionalProperties: false }),
          execute: () => "lookup result",
        }),
      },
      turnBoundaryHandler: (context) => {
        boundaryCount += 1;
        sequence.push(`boundary:${context.executedToolCallCount}`);
        modelInputs.push(context.modelInputMessages);
        return boundaryCount === 1 ? { append: syntheticResultMessages("subagent-result-1") } : {};
      },
    });
    agent.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "tool") {
        const part = event.message.content[0];
        sequence.push(`tool:${part?.type === "tool-result" ? part.toolName : "unknown"}`);
      }
      if (event.type === "agent_end") sequence.push("agent_end");
    });

    await agent.prompt("start");

    expect(sequence.indexOf("tool:lookup")).toBeLessThan(sequence.indexOf("boundary:1"));
    expect(sequence.indexOf("boundary:1")).toBeLessThan(sequence.indexOf("tool:subagent_result"));
    expect(sequence.indexOf("tool:subagent_result")).toBeLessThan(
      sequence.lastIndexOf("boundary:0"),
    );
    expect(sequence.at(-1)).toBe("agent_end");
    expect(modelInputs).toHaveLength(2);
    expect(modelInputs[1]?.some((message) => hasToolResult(message, "subagent-result-1"))).toBe(
      true,
    );
  });

  it("normalizes boundary tool messages before insertion, events, and the next model call", async () => {
    const model = mockModel([streamOf(finish("stop")), streamOf(finish("stop"))]);
    const historyToolMessage: ToolModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "history-call",
          toolName: "history_tool",
          output: { type: "text", value: "existing history" },
        },
      ],
    };
    const boundaryToolMessage: ToolModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "boundary-1",
          toolName: "boundary_one",
          output: { type: "text", value: "raw boundary one" },
        },
        {
          type: "tool-approval-response",
          approvalId: "boundary-approval",
          approved: true,
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "boundary-2",
          toolName: "boundary_two",
          output: { type: "text", value: "raw boundary two" },
        },
      ],
    };
    const normalizationContexts: Array<{
      toolCallId: string;
      toolName: string;
      bypassGenericOutputNormalizer?: boolean;
    }> = [];
    const toolEvents: ToolModelMessage[] = [];
    let boundaries = 0;
    const agent = createAgent({
      model,
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "history-call",
              toolName: "history_tool",
              input: {},
            },
          ],
        },
        historyToolMessage,
      ],
      normalizeToolResultOutput: (_output, context) => {
        normalizationContexts.push(context);
        return { type: "text", value: `normalized:${context.toolCallId}` };
      },
      turnBoundaryHandler: () => {
        boundaries += 1;
        if (boundaries !== 1) return {};
        return {
          append: [
            {
              role: "assistant",
              content: [
                {
                  type: "tool-call",
                  toolCallId: "boundary-1",
                  toolName: "boundary_one",
                  input: {},
                  providerExecuted: true,
                },
                {
                  type: "tool-approval-request",
                  approvalId: "boundary-approval",
                  toolCallId: "boundary-1",
                },
                {
                  type: "tool-call",
                  toolCallId: "boundary-2",
                  toolName: "boundary_two",
                  input: {},
                  providerExecuted: true,
                },
              ],
            },
            boundaryToolMessage,
          ],
        };
      },
    });
    agent.setGenericOutputNormalizerBypassTools(
      new Set(["history_tool", "boundary_one", "boundary_two"]),
    );
    agent.subscribe((event) => {
      if (event.type === "message_end" && hasToolResult(event.message, "boundary-1")) {
        toolEvents.push(event.message);
      }
    });

    await agent.prompt("use boundary outputs");

    expect(normalizationContexts).toEqual([
      { toolCallId: "boundary-1", toolName: "boundary_one" },
      { toolCallId: "boundary-2", toolName: "boundary_two" },
    ]);
    expect(toolEvents).toHaveLength(1);
    expect(toolEvents[0]?.content).toEqual([
      {
        type: "tool-result",
        toolCallId: "boundary-1",
        toolName: "boundary_one",
        output: { type: "text", value: "normalized:boundary-1" },
      },
      {
        type: "tool-approval-response",
        approvalId: "boundary-approval",
        approved: true,
        providerExecuted: true,
      },
      {
        type: "tool-result",
        toolCallId: "boundary-2",
        toolName: "boundary_two",
        output: { type: "text", value: "normalized:boundary-2" },
      },
    ]);
    expect(agent.state.messages[1]).toEqual(historyToolMessage);
    expect(agent.state.messages.find((message) => hasToolResult(message, "boundary-1"))).toEqual(
      toolEvents[0],
    );
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain("normalized:boundary-1");
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain("normalized:boundary-2");
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain("raw boundary one");
  });

  it("forces another model turn when a stop boundary injects a result", async () => {
    const model = mockModel([streamOf(finish("stop")), textStream("text-2", "used child result")]);
    let boundaries = 0;
    let agentEnds = 0;
    const agent = createAgent({
      model,
      turnBoundaryHandler: () => {
        boundaries += 1;
        return boundaries === 1 ? { append: syntheticResultMessages("subagent-result-stop") } : {};
      },
    });
    agent.subscribe((event) => {
      if (event.type === "agent_end") agentEnds += 1;
    });

    await agent.prompt("start");

    expect(boundaries).toBe(2);
    expect(agentEnds).toBe(1);
    expect(agent.state.messages.at(-1)?.role).toBe("assistant");
  });

  it("waits for every parallel tool result before invoking the boundary", async () => {
    const model = mockModel([
      streamOf(
        toolCallPart("read-1", "read_file"),
        toolCallPart("glob-1", "glob"),
        finish("tool-calls"),
      ),
      streamOf(finish("stop")),
    ]);
    let appendedToolResults = 0;
    const executedToolNames: string[] = [];
    const firstBoundary: { executed: number; appended: number }[] = [];
    const agent = createAgent({
      model,
      tools: {
        read: tool({
          description: "read",
          inputSchema: jsonSchema({ type: "object", additionalProperties: false }),
          execute: async () => {
            // test-wait-justification: keeps one tool active to verify parallel tool completion boundary accounting
            await Bun.sleep(5);
            return "read";
          },
        }),
        glob: tool({
          description: "glob",
          inputSchema: jsonSchema({ type: "object", additionalProperties: false }),
          execute: () => "glob",
        }),
      },
      turnBoundaryHandler: (context) => {
        if (context.executedToolCallCount > 0) {
          firstBoundary.push({
            executed: context.executedToolCallCount,
            appended: appendedToolResults,
          });
        }
        return {};
      },
    });
    agent.subscribe((event) => {
      if (event.type === "tool_execution_start") executedToolNames.push(event.toolName);
      if (event.type === "message_end" && event.message.role === "tool") {
        appendedToolResults += 1;
      }
    });

    await agent.prompt("start");

    expect(firstBoundary).toEqual([{ executed: 2, appended: 2 }]);
    expect(executedToolNames).toEqual(["read", "glob"]);
  });

  it("executes provider-originated legacy tool names through canonical tools", async () => {
    let executions = 0;
    const agent = createAgent({
      model: fakeModel(),
      tools: {
        patch: noInputTool(() => {
          executions += 1;
          return "patched";
        }),
      },
    });

    const outcome = await agent.executeExternalToolCall({
      toolCallId: "legacy-patch",
      toolName: "apply_patch",
      input: {},
    });

    expect(executions).toBe(1);
    expect(outcome.isError).toBe(false);
    expect(outcome.result).toBe("patched");
  });

  it("does not alias an exact legacy-named tool", async () => {
    const executions: string[] = [];
    const agent = createAgent({
      model: fakeModel(),
      tools: {
        read: noInputTool(() => executions.push("read")),
        read_file: noInputTool(() => executions.push("read_file")),
      },
    });

    await agent.executeExternalToolCall({
      toolCallId: "exact-legacy-read",
      toolName: "read_file",
      input: {},
    });

    expect(executions).toEqual(["read_file"]);
  });

  it("rejects other calls in a turn containing an exclusive tool", async () => {
    const model = mockModel([
      streamOf(
        toolCallPart("skill-1", "skill"),
        toolCallPart("bash-1", "bash"),
        finish("tool-calls"),
      ),
      streamOf(finish("stop")),
    ]);
    let skillCalls = 0;
    let bashCalls = 0;
    const agent = createAgent({
      model,
      tools: {
        skill: noInputTool(() => {
          skillCalls += 1;
          return { instructions: "read first" };
        }),
        bash: noInputTool(() => {
          bashCalls += 1;
          return "should not run";
        }),
      },
      exclusiveToolNames: new Set(["skill"]),
    });

    await agent.prompt("start");

    expect(skillCalls).toBe(1);
    expect(bashCalls).toBe(0);
    expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain(
      "was not executed because an exclusive tool was selected",
    );
  });

  it("does not append a boundary decision after the run is aborted", async () => {
    const model = mockModel(streamOf(finish("stop")));
    const boundaryGate = gate();
    const agent = createAgent({
      model,
      turnBoundaryHandler: async () => {
        await boundaryGate.hold();
        return { append: syntheticResultMessages("subagent-result-aborted") };
      },
    });

    const run = agent.prompt("start");
    await boundaryGate.entered;
    agent.abort();
    boundaryGate.release();
    await run;

    expect(
      agent.state.messages.some((message) => hasToolResult(message, "subagent-result-aborted")),
    ).toBe(false);
  });
});

describe("AiSdkPiAgent tool-call expansion", () => {
  it("runs all provider-emitted calls through the shared eight-worker scheduler", async () => {
    const toolNames = Array.from({ length: 8 }, (_, index) => `worker_${index + 1}`);
    const model = mockModel([
      streamOf(
        ...toolNames.map((toolName, index) => toolCallPart(`worker-call-${index + 1}`, toolName)),
        finish("tool-calls"),
      ),
      streamOf(finish("stop")),
    ]);
    let active = 0;
    let peak = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tools = Object.fromEntries(
      toolNames.map((toolName) => [
        toolName,
        noInputTool(async () => {
          active += 1;
          peak = Math.max(peak, active);
          if (active === 8) release?.();
          await gate;
          active -= 1;
          return { ok: true };
        }),
      ]),
    );
    const agent = createAgent({ model, tools });

    await agent.prompt("run all workers");

    expect(peak).toBe(8);
    const resultIds = agent.state.messages
      .filter((message): message is ToolModelMessage => message.role === "tool")
      .flatMap((message) =>
        message.content
          .filter((part) => part.type === "tool-result")
          .map((part) => part.toolCallId),
      );
    expect(resultIds).toEqual(toolNames.map((_, index) => `worker-call-${index + 1}`));
  });
});
