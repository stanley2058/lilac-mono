import type {
  ResponsesClientEvent,
  ResponsesServerEvent,
} from "openai/resources/responses/responses";
import { describe, expect, test } from "bun:test";
import { tool, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { AiSdkAgentAdapter } from "../ai-sdk/adapter";
import { createCodexWebSocketEventNormalizer } from "../codex/compatibility";
import { Panic, Result, type Result as ResultType } from "better-result";
import { z } from "zod";
import {
  AgentAdapterFailure,
  type AgentAdapter,
  type AgentExecutionEvent,
  type AgentExecution,
} from "../../agent-adapter";
import { AgentExecutor } from "../../agent-executor";
import { buildGeneratedMessage, generatedMessageMetadata } from "../../generated-message";
import { MAX_LENGTH_RECOVERIES } from "../../agent-runtime-support";
import { AiSdkPiAgent } from "../../ai-sdk-pi-agent";
import { textStream } from "../../tests/test-support";
import { createTransientModelRetryController } from "../../transient-model-retry";
import { createLogger } from "@stanley2058/lilac-utils/logging";
import type { AgentExecutionHost } from "../../agent-execution-host";
import {
  OpenAIResponsesAgentAdapter,
  supportsOpenAINativeSteering,
  type OpenAIResponsesAdapterOptions,
} from "./adapter";
import {
  createResponsesDiagnostics,
  type ResponsesDiagnosticFields,
  type ResponsesDiagnostics,
} from "./diagnostics";
import { openAIRequestCodec } from "./input";
import type { OpenAIResponsesSocket } from "./socket";
import { createOpenAIResponsesConnectionPool } from "./connection";
import { createResponsesTransport } from "./transport";

type AgentExecutionEventPayload = AgentExecutionEvent extends infer Event
  ? Event extends AgentExecutionEvent
    ? Omit<Event, "attemptId" | "sequence">
    : never
  : never;

function unavailable(message: string, replaySafety: "safe" | "reconcile" = "safe") {
  return new AgentAdapterFailure({ reason: "unavailable", message, replaySafety });
}

function settledError(run: Promise<void>): Promise<unknown> {
  return run.then(
    () => undefined,
    (error: unknown) => error,
  );
}

function sseFallback(onPrompt?: (prompt: string) => void) {
  return new AiSdkAgentAdapter({
    system: "test",
    model: new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        onPrompt?.(JSON.stringify(prompt));
        return textStream("t", "fallback answer");
      },
    }),
  });
}

function boundaryFallback(
  payloads: readonly AgentExecutionEventPayload[],
  overrides: Partial<AgentExecution> = {},
): AgentAdapter<AgentExecutionHost> {
  return {
    createExecution: ({ attemptId }) => ({
      attemptId,
      capabilities: { steering: "boundary", followUp: "boundary", interruption: "restart" },
      events: {
        async *[Symbol.asyncIterator]() {
          for (const [sequence, payload] of payloads.entries())
            yield { ...payload, attemptId, sequence };
        },
      },
      start: () => Result.ok(undefined),
      submitInput: () => Result.err(unavailable("boundary only")),
      interrupt: async () => Result.ok(undefined),
      cancel: async () => Result.ok(undefined),
      dispose: async () => Result.ok(undefined),
      ...overrides,
    }),
  };
}

class Mailbox<T> {
  private values: T[] = [];
  private readers: Array<(value: IteratorResult<T>) => void> = [];
  private closed = false;
  push(value: T) {
    const reader = this.readers.shift();
    if (reader) reader({ done: false, value });
    else this.values.push(value);
  }
  close() {
    this.closed = true;
    for (const reader of this.readers.splice(0)) reader({ done: true, value: undefined });
  }
  async next(): Promise<IteratorResult<T>> {
    const value = this.values.shift();
    if (value !== undefined) return { done: false, value };
    if (this.closed) return { done: true, value: undefined };
    return await new Promise((resolve) => this.readers.push(resolve));
  }
  [Symbol.asyncIterator]() {
    return this;
  }
}

class SocketFixture implements OpenAIResponsesSocket {
  readonly events = new Mailbox<ResultType<ResponsesServerEvent, AgentAdapterFailure>>();
  readonly sent: Record<string, unknown>[] = [];
  closeFailure: Panic | undefined;
  onClose: (() => void) | undefined;
  onSend: (() => void) | undefined;
  private readonly outgoing = new Mailbox<Record<string, unknown>>();
  send(payload: ResponsesClientEvent) {
    const value = { ...payload };
    this.sent.push(value);
    this.outgoing.push(value);
    this.onSend?.();
    return Result.ok(undefined);
  }
  close() {
    this.events.close();
    const onClose = this.onClose;
    this.onClose = undefined;
    onClose?.();
    if (this.closeFailure) throw this.closeFailure;
  }
  emit(value: object) {
    this.events.push(Result.ok(value as ResponsesServerEvent));
  }
  async nextSend() {
    return (await this.outgoing.next()).value;
  }
  created(id: string, previous?: string) {
    this.emit({
      type: "response.created",
      response: { id, previous_response_id: previous, status: "in_progress", output: [] },
    });
  }
  finished(id: string, text: string, steered = false, output?: object[]) {
    this.emit({
      type: steered ? "response.incomplete" : "response.completed",
      response: {
        id,
        status: steered ? "incomplete" : "completed",
        incomplete_details: steered ? { reason: "steered" } : undefined,
        output: output ?? [
          {
            type: "message",
            id: `${id}-message`,
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        ],
      },
    });
  }
  accepted(parent: string, id = "s1") {
    this.emit({ type: "response.steer.accepted", steer: { id, previous_response_id: parent } });
  }
}

function fixture(
  options: Partial<ConstructorParameters<typeof AgentExecutor>[0]> = {},
  nativeOptions: Partial<OpenAIResponsesAdapterOptions> = {},
) {
  const socket = new SocketFixture();
  const events = new Mailbox<AgentExecutionEvent>();
  const allEvents: AgentExecutionEvent[] = [];
  let currentExecution: AgentExecution | undefined;
  const native = new OpenAIResponsesAgentAdapter({
    model: "gpt-6-astra",
    transport: "websocket",
    nativeToolSearch: true,
    connect: async () => Result.ok(socket),
    ...nativeOptions,
  });
  const adapter: AgentAdapter<AgentExecutionHost> = {
    createExecution(context) {
      const execution = native.createExecution(context);
      currentExecution = execution;
      return {
        attemptId: execution.attemptId,
        get capabilities() {
          return execution.capabilities;
        },
        events: {
          async *[Symbol.asyncIterator]() {
            for await (const event of execution.events) {
              allEvents.push(event);
              yield event;
              events.push(event);
            }
          },
        },
        start: () => execution.start(),
        submitInput: (input) => execution.submitInput(input),
        interrupt: () => execution.interrupt(),
        cancel: () => execution.cancel(),
        dispose: () => execution.dispose(),
      };
    },
  };
  const retained: string[] = [];
  const checkpoints: (readonly ModelMessage[])[] = [];
  const agent = new AgentExecutor({
    system: "test",
    ...options,
    adapter,
    recoveryCheckpointHandler(messages, ids) {
      checkpoints.push(messages);
      retained.push(...ids);
    },
  });
  async function observed(type: AgentExecutionEvent["type"]) {
    for await (const event of events) if (event.type === type) return event;
    throw new Error(`No ${type} event`);
  }
  return {
    socket,
    agent,
    retained,
    checkpoints,
    observed,
    allEvents,
    getExecution: () => {
      if (!currentExecution) throw new Error("Execution has not started");
      return currentExecution;
    },
  };
}

function hasText(agent: AgentExecutor, text: string) {
  return agent.state.messages.some(
    (message) => message.role === "user" && message.content === text,
  );
}

describe("native overload recovery", () => {
  for (const failureAt of [
    "connect",
    "stream-error",
    "response-failed",
    "tool-continuation",
  ] as const) {
    for (const exhaustFallback of [false, true]) {
      test(`${failureAt} retries each model before ${exhaustFallback ? "exhausting fallback" : "recovering on fallback"}`, async () => {
        const models = [
          new MockLanguageModelV4({ modelId: "primary" }),
          new MockLanguageModelV4({ modelId: "fallback" }),
        ];
        const attempts: string[] = [];
        let toolCalls = 0;
        let advances = 0;
        const agent = new AiSdkPiAgent({
          model: models[0]!,
          system: "test",
          modelSpecifier: "codex/primary",
          tools: {
            lookup: tool({
              inputSchema: z.object({}),
              execute: () => {
                toolCalls++;
                return "looked up";
              },
            }),
          },
          adapterFactory(settings) {
            attempts.push(settings.modelSpecifier!);
            const recover = !exhaustFallback && attempts.length === 4;
            const socket = new SocketFixture();
            socket.onSend = () => {
              const id = `response-${attempts.length}-${socket.sent.length}`;
              socket.created(id);
              if (recover) {
                socket.finished(id, "recovered");
                return;
              }
              if (failureAt === "tool-continuation" && toolCalls === 0) {
                socket.finished(id, "", false, [
                  {
                    type: "function_call",
                    id: "lookup-item",
                    call_id: "lookup-call",
                    name: "lookup",
                    arguments: "{}",
                  },
                ]);
                return;
              }
              const error = {
                code: "server_is_overloaded",
                message: "Our servers are currently overloaded. Please try again later.",
              };
              socket.emit(
                failureAt === "stream-error"
                  ? { type: "error", ...error }
                  : {
                      type: "response.failed",
                      response: { id, status: "failed", output: [], error },
                    },
              );
            };
            return new OpenAIResponsesAgentAdapter({
              model: settings.model === models[0] ? "primary" : "fallback",
              transport: "websocket",
              connect: async () =>
                failureAt === "connect" && !recover
                  ? Result.err(unavailable("server_is_overloaded"))
                  : Result.ok(socket),
            });
          },
        });
        const retry = createTransientModelRetryController({
          retry: { enabled: true, maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
          logger: createLogger({ module: "native-overload-test", logLevel: "fatal" }),
          requestId: "request",
          sessionId: "session",
          modelSpec: "codex/primary",
          advanceModel: async () => {
            advances++;
            if (advances > 1) return { ok: false, reason: "fallback-chain-exhausted" };
            agent.setModel(models[1]!, undefined, "codex/fallback");
            return { ok: true, modelSpec: "codex/fallback" };
          },
        });
        agent.setTurnErrorHandler(retry.handler);
        const result = await agent.prompt("question").then(
          () => "completed",
          () => "failed",
        );
        expect(attempts).toEqual([
          "codex/primary",
          "codex/primary",
          "codex/fallback",
          "codex/fallback",
        ]);
        expect(result).toBe(exhaustFallback ? "failed" : "completed");
        expect(advances).toBe(exhaustFallback ? 2 : 1);
        expect(toolCalls).toBe(failureAt === "tool-continuation" ? 1 : 0);
        if (!exhaustFallback)
          expect(JSON.stringify(agent.state.messages.at(-1))).toContain("recovered");
      });
    }
  }

  test.each(["before-step", "transform-messages"] as const)(
    "retries overload text in %s failures without falling back",
    async (phase) => {
      let advances = 0;
      const fail = () => {
        throw new Error("overloaded preparation dependency");
      };
      const retry = createTransientModelRetryController({
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
        logger: createLogger({ module: "native-overload-test", logLevel: "fatal" }),
        requestId: "request",
        sessionId: "session",
        modelSpec: "codex/primary",
        advanceModel: async () => {
          advances++;
          return { ok: true, modelSpec: "codex/fallback" };
        },
      });
      const phases: Array<string | undefined> = [];
      const { agent, socket } = fixture({
        ...(phase === "before-step" ? { beforeStep: fail } : { prepareFullModelView: fail }),
        turnErrorHandler: (error, context) => {
          phases.push(context.phase);
          return retry.handler(error, context);
        },
      });
      await expect(agent.prompt("question")).rejects.toThrow("overloaded preparation dependency");
      expect(phases).toEqual([phase, phase]);
      expect(advances).toBe(0);
      expect(socket.sent).toHaveLength(0);
    },
  );
});

test.each([false, true])(
  "settles reasoning before the turn ends, Codex normalization: %s",
  async (codex) => {
    const { socket, agent, observed, allEvents } = fixture();
    const normalize = createCodexWebSocketEventNormalizer();
    const emit = (event: object) =>
      socket.emit(codex ? normalize(event as ResponsesServerEvent) : event);
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    emit({
      type: "response.reasoning_summary_text.delta",
      item_id: "rs1",
      summary_index: 0,
      delta: "Checking",
    });
    emit({
      type: "response.reasoning_summary_text.done",
      item_id: "rs1",
      summary_index: 0,
      text: "Checking the code",
    });
    emit({
      type: "response.reasoning_summary_part.done",
      item_id: "rs1",
      summary_index: 0,
      part: { type: "summary_text", text: "Checking the code" },
    });
    const item = {
      type: "reasoning",
      id: "rs1",
      summary: [{ type: "summary_text", text: "Checking the code" }],
    };
    emit({ type: "response.output_item.done", item });
    // A following item proves completion was delivered before the turn settled.
    socket.emit({
      type: "response.output_text.delta",
      item_id: "m1",
      content_index: 0,
      delta: "Next step",
    });
    while (true) {
      const event = await observed("output");
      if (event.type === "output" && event.output.kind === "text") break;
    }
    const reasoning = allEvents.flatMap((event) =>
      event.type === "output" && event.output.kind === "reasoning" ? [event.output] : [],
    );
    expect(reasoning.filter((output) => output.phase === "end")).toMatchObject([
      { kind: "reasoning", phase: "end", id: "rs1:0" },
    ]);
    if (codex)
      expect(
        reasoning
          .filter((output) => output.phase === "delta")
          .map((output) => output.delta)
          .join(""),
      ).toBe("Checking the code");
    socket.finished("r1", "Done");
    await run;
  },
);

function diagnosticFixture(
  flush: () => Promise<void> = async () => {},
  writeLog: (event: string) => void = () => {},
) {
  const logs: Array<{ event: string; fields: ResponsesDiagnosticFields; level: string }> = [];
  const base = createResponsesDiagnostics(
    {
      provider: "openai",
      model: "gpt-6-astra",
      requestId: "request-test",
      sessionId: "session-test",
    },
    (level, event, fields) => {
      logs.push({ level, event, fields });
      writeLog(event);
    },
  );
  const scoped = (diagnostics: ResponsesDiagnostics): ResponsesDiagnostics => ({
    ...diagnostics,
    withContext: (context) => scoped(diagnostics.withContext(context)),
    flush,
  });
  return { logs, diagnostics: scoped(base) };
}

describe("OpenAI Responses native execution", () => {
  for (const [model, steering] of [
    ["gpt-6-astra", "native"],
    ["gpt-5.4", "boundary"],
  ] as const)
    test(`logs ${steering} capability before any input delivery on ${model}`, async () => {
      const { diagnostics, logs } = diagnosticFixture();
      const { socket, agent } = fixture({}, { model, diagnostics });
      const run = agent.prompt("private prompt content");
      await socket.nextSend();
      socket.created("r1");
      socket.finished("r1", "private response content");
      await run;
      expect(logs.find((log) => log.event === "execution.started")).toMatchObject({
        fields: {
          requestId: "request-test",
          sessionId: "session-test",
          attemptId: expect.any(String),
          model,
          transport: "websocket",
          steering,
        },
      });
      expect(logs.find((log) => log.event === "execution.finished")).toMatchObject({
        fields: { status: "completed" },
      });
      expect(JSON.stringify(logs)).not.toContain("private");
    });

  test("ordinary trace flush failures do not fail a completed response", async () => {
    let flushes = 0;
    const { diagnostics } = diagnosticFixture(async () => {
      flushes++;
      throw new Error("disk unavailable");
    });
    const { socket, agent } = fixture({}, { diagnostics });
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    socket.finished("r1", "answer");
    await run;
    expect(flushes).toBe(1);
  });

  for (const failureSource of ["none", "execution", "socket", "flush"] as const)
    test(`terminal logging Panic settles event consumption after ${failureSource} failure`, async () => {
      const original = new Panic({ message: "original failure" });
      const loggerPanic = new Panic({ message: "terminal logger failure" });
      const { diagnostics, logs } = diagnosticFixture(
        async () => {
          if (failureSource === "flush") throw original;
        },
        (event) => {
          if (event === "execution.finished") throw loggerPanic;
        },
      );
      const { socket, agent, allEvents } = fixture(
        {},
        {
          diagnostics,
          ...(failureSource === "execution"
            ? {
                connect: async () => {
                  throw original;
                },
              }
            : {}),
        },
      );
      if (failureSource === "socket") socket.closeFailure = original;
      const run = settledError(agent.prompt("question"));
      if (failureSource !== "execution") {
        await socket.nextSend();
        socket.created("r1");
        socket.finished("r1", "answer");
      }
      const expected = failureSource === "none" ? loggerPanic : original;
      expect(await run).toBe(expected);
      const terminal = allEvents.find((event) => event.type === "terminal");
      expect(terminal).toMatchObject({ type: "terminal", outcome: { status: "failed" } });
      if (terminal?.type === "terminal" && terminal.outcome.status === "failed")
        expect(terminal.outcome.error.cause).toBe(expected);
      expect(logs.filter((log) => log.event === "execution.finished")).toHaveLength(1);
      expect(agent.state.isStreaming).toBe(false);
    });

  test("ordinary terminal logger failure does not change completion", async () => {
    const { diagnostics } = diagnosticFixture(undefined, (event) => {
      if (event === "execution.finished") throw new Error("log sink unavailable");
    });
    const { socket, agent, allEvents } = fixture({}, { diagnostics });
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    socket.finished("r1", "answer");
    await run;
    expect(allEvents.find((event) => event.type === "terminal")).toMatchObject({
      outcome: { status: "completed" },
    });
  });

  for (const control of ["cancel", "interrupt"] as const)
    for (const failureKind of ["panic", "ordinary"] as const)
      test(`${control} always closes the socket when its diagnostic throws ${failureKind}`, async () => {
        const error =
          failureKind === "panic"
            ? new Panic({ message: "control log failed" })
            : new Error("log sink unavailable");
        const { diagnostics, logs } = diagnosticFixture(undefined, (event) => {
          if (event === `execution.${control}`) throw error;
        });
        const { socket, agent, getExecution, allEvents } = fixture({}, { diagnostics });
        let closed = false;
        socket.onClose = () => {
          closed = true;
        };
        const run = settledError(agent.prompt("question"));
        await socket.nextSend();
        expect((await getExecution()[control]()).isOk()).toBe(true);
        expect(await run).toBe(failureKind === "panic" ? error : undefined);
        expect(closed).toBe(true);
        expect(allEvents.find((event) => event.type === "terminal")).toMatchObject({
          outcome: {
            status:
              failureKind === "panic"
                ? "failed"
                : control === "cancel"
                  ? "cancelled"
                  : "interrupted",
          },
        });
        expect(logs.filter((log) => log.event === "execution.finished")).toHaveLength(1);
      });

  for (const fallbackFails of [false, true])
    for (const flushFails of [false, true])
      test(`fallback waits for diagnostic cleanup with fallback failure=${fallbackFails}, flush failure=${flushFails}`, async () => {
        const original = new Panic({ message: "fallback execution failed" });
        const cleanup = new Panic({ message: "trace flush failed" });
        const terminalLog = new Panic({ message: "terminal log failed" });
        const flushStarted = Promise.withResolvers<void>();
        const releaseFlush = Promise.withResolvers<void>();
        const failure = new AgentAdapterFailure({
          reason: "unavailable",
          replaySafety: "reconcile",
          message: "fallback failure",
          cause: original,
        });
        const fallback = boundaryFallback([
          {
            type: "terminal",
            outcome: fallbackFails ? { status: "failed", error: failure } : { status: "completed" },
          },
        ]);
        const { diagnostics, logs } = diagnosticFixture(
          async () => {
            flushStarted.resolve();
            await releaseFlush.promise;
            if (flushFails) throw cleanup;
          },
          (event) => {
            if (event === "execution.finished") throw terminalLog;
          },
        );
        const { agent, allEvents } = fixture(
          {},
          {
            diagnostics,
            fallback,
            transport: "auto",
            connect: async () => Result.err(unavailable("upgrade rejected")),
          },
        );
        const run = settledError(agent.prompt("question"));
        await flushStarted.promise;
        expect(allEvents.some((event) => event.type === "terminal")).toBe(false);
        releaseFlush.resolve();
        const expected = fallbackFails ? original : flushFails ? cleanup : terminalLog;
        expect(await run).toBe(expected);
        expect(logs.filter((log) => log.event === "execution.finished")).toHaveLength(1);
        expect(allEvents.find((event) => event.type === "terminal")).toMatchObject({
          outcome: { status: "failed" },
        });
      });

  test("gates steering to exact Astra and compatible execution settings", () => {
    const eligible = { model: "gpt-6-astra", transport: "websocket" as const };
    expect(supportsOpenAINativeSteering(eligible, undefined)).toBe(true);
    for (const model of ["gpt-6-astra-preview", "gpt-6", "gpt-5.4", "openai/gpt-6-astra"])
      expect(supportsOpenAINativeSteering({ ...eligible, model }, undefined)).toBe(false);
    for (const openai of [
      { conversation: "c1" },
      { contextManagement: [{ type: "compaction" }] },
      { compactionTrigger: 100 },
    ])
      expect(supportsOpenAINativeSteering(eligible, { openai })).toBe(false);
  });

  for (const steered of [false, true])
    test(`acceptance waits for successor commitment after parent ${steered ? "incomplete steered" : "normal completion"}`, async () => {
      const { socket, agent, retained, observed } = fixture();
      const run = agent.prompt("question");
      expect((await socket.nextSend()).type).toBe("response.create");
      const inputId = agent.steer("correction");
      expect(socket.sent).toHaveLength(1);
      socket.created("r1");
      expect(await socket.nextSend()).toMatchObject({
        type: "response.steer",
        previous_response_id: "r1",
      });
      socket.accepted("r1");
      await observed("delivery");
      expect(hasText(agent, "correction")).toBe(false);
      expect(retained).toEqual([]);
      socket.finished("r1", "parent", steered);
      await observed("history-commit");
      expect(hasText(agent, "correction")).toBe(false);
      socket.created("r2", "r1");
      await observed("history-commit");
      expect(hasText(agent, "correction")).toBe(true);
      expect(retained).toEqual([inputId]);
      socket.finished("r2", "successor");
      await run;
      expect(socket.sent).toHaveLength(2);
      expect(agent.getQueuedSteeringIds()).toEqual([]);
    });

  test("normal parent completion before acceptance still waits for the automatic successor", async () => {
    const { socket, agent, observed } = fixture();
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    agent.steer("correction");
    await socket.nextSend();
    socket.finished("r1", "parent");
    await observed("history-commit");
    expect(socket.sent).toHaveLength(2);
    expect(agent.state.isStreaming).toBe(true);
    socket.accepted("r1");
    socket.created("r2", "r1");
    socket.finished("r2", "done");
    await run;
    expect(hasText(agent, "correction")).toBe(true);
    expect(socket.sent).toHaveLength(2);
  });

  test("steers during streamed output and keeps partial text out of canonical history", async () => {
    const { socket, agent, observed } = fixture();
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    socket.emit({ type: "response.output_text.delta", item_id: "m1", delta: "partial" });
    await observed("output");
    expect(agent.state.messages).toEqual([{ role: "user", content: "question" }]);
    agent.steer("correction");
    expect((await socket.nextSend()).type).toBe("response.steer");
    socket.accepted("r1");
    socket.finished("r1", "completed block", true);
    socket.created("r2", "r1");
    socket.finished("r2", "done");
    await run;
    expect(JSON.stringify(agent.state.messages)).not.toContain("partial");
    expect(hasText(agent, "correction")).toBe(true);
  });

  test("serializes multiple steering submissions against successive parents", async () => {
    const { socket, agent, retained, observed } = fixture();
    agent.setSteeringMode("one-at-a-time");
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    const first = agent.steer("first");
    await socket.nextSend();
    socket.accepted("r1");
    await observed("delivery");
    const second = agent.steer("second");
    expect(socket.sent).toHaveLength(2);
    socket.finished("r1", "parent", true);
    socket.created("r2", "r1");
    expect(await socket.nextSend()).toMatchObject({
      type: "response.steer",
      previous_response_id: "r2",
    });
    expect(retained).toEqual([first]);
    socket.accepted("r2", "s2");
    socket.finished("r2", "middle", true);
    socket.created("r3", "r2");
    socket.finished("r3", "done");
    await run;
    expect(retained).toEqual([first, second]);
  });

  test("returns a rejected steer for explicit boundary delivery", async () => {
    const { diagnostics, logs } = diagnosticFixture();
    const { socket, agent, retained } = fixture({}, { diagnostics });
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    const id = agent.steer("correction");
    await socket.nextSend();
    socket.emit({
      type: "response.steer.failed",
      steer: { id: "s1", previous_response_id: "r1" },
      error: { message: "too late" },
    });
    socket.finished("r1", "parent");
    const continuation = await socket.nextSend();
    expect(continuation.type).toBe("response.create");
    expect(JSON.stringify(continuation.input)).toContain("correction");
    socket.created("r2");
    socket.finished("r2", "done");
    await run;
    expect(retained).toEqual([id]);
    expect(logs.find((log) => log.event === "execution.input_boundary")).toMatchObject({
      fields: {
        inputId: id,
        reason: "provider_rejected",
        steering: "boundary",
        attemptId: expect.any(String),
      },
    });
    expect(logs.find((log) => log.event === "execution.input_submitted")).toMatchObject({
      fields: { inputId: id, responseId: "r1", delivery: "native" },
    });
  });

  for (const nativeToolSearch of [true, false])
    test(`sends a notice discovered during an accepted steer's tool before the successor (search: ${nativeToolSearch})`, async () => {
      const started = Promise.withResolvers<void>();
      const result = Promise.withResolvers<string>();
      const notice = buildGeneratedMessage({
        kind: "restart_notice",
        id: "gap",
        content: "Core downtime during lookup. Verify results.",
      });
      let interrupted = false;
      const { socket, agent, retained } = fixture(
        {
          debug: { captureModelViewMessages: true },
          deferredToolNames: () => ["extra"],
          tools: {
            lookup: tool({
              inputSchema: z.object({}),
              execute: () => {
                started.resolve();
                return result.promise;
              },
            }),
            find_tools: tool({ inputSchema: z.object({}), execute: () => "ok" }),
            extra: tool({ inputSchema: z.object({}), execute: () => "ok" }),
          },
          beforeStep: () => agent.setActiveTools(new Set(["lookup", "find_tools"])),
        },
        { nativeToolSearch },
      );
      agent.setDecorateRequestPayload((messages) =>
        interrupted && !messages.some((message) => generatedMessageMetadata(message)?.id === "gap")
          ? [...messages, notice]
          : [...messages],
      );
      const run = agent.prompt("question");
      await socket.nextSend();
      socket.created("r1");
      const first = agent.steer("correction");
      expect((await socket.nextSend()).type).toBe("response.steer");
      socket.accepted("r1");
      socket.finished("r1", "", false, [
        { type: "function_call", id: "fc", call_id: "call", name: "lookup", arguments: "{}" },
      ]);
      await started.promise;
      interrupted = true;
      result.resolve("saved");
      const successor = await socket.nextSend();
      expect(successor.previous_response_id).toBe("r1");
      expect(JSON.stringify(successor.input)).toContain("Core downtime during lookup");
      expect(successor.input).toMatchObject([
        { type: "function_call_output", call_id: "call" },
        { role: "user" },
      ]);
      expect(agent.getLatestModelView()?.messages.at(-1)).toEqual(notice);
      socket.created("r2", "r1");
      interrupted = false;
      const second = agent.steer("another correction");
      expect(await socket.nextSend()).toMatchObject({
        type: "response.steer",
        previous_response_id: "r2",
      });
      socket.accepted("r2", "s2");
      socket.finished("r2", "parent", true);
      socket.created("r3", "r2");
      socket.finished("r3", "done");
      await run;
      expect(retained).toEqual([first, second]);
      expect(
        agent.state.messages.filter((message) => generatedMessageMetadata(message)?.id === "gap"),
      ).toHaveLength(1);
    });

  test("a tool selection change during a steer leaves its inherited step intact", async () => {
    const selected = new Set(["find_tools"]);
    const notice = buildGeneratedMessage({
      kind: "restart_notice",
      id: "gap",
      content: "Core downtime during tool lookup.",
    });
    const { agent, socket, retained } = fixture(
      {
        tools: {
          find_tools: tool({
            inputSchema: z.object({}),
            execute: () => {
              selected.add("extra");
              return "found extra";
            },
          }),
          extra: tool({ inputSchema: z.object({}), execute: () => "ok" }),
        },
        beforeStep: () => agent.setActiveTools(new Set(selected)),
        decorateRequestPayload: (messages) =>
          selected.has("extra") ? [...messages, notice] : [...messages],
      },
      { nativeToolSearch: false },
    );
    const run = agent.prompt("question");
    const first = await socket.nextSend();
    socket.created("r1");
    const steer = agent.steer("correction");
    expect((await socket.nextSend()).type).toBe("response.steer");
    socket.accepted("r1");
    socket.finished("r1", "", true, [
      { type: "function_call", id: "fc", call_id: "search", name: "find_tools", arguments: "{}" },
    ]);
    const continuation = await socket.nextSend();
    expect(continuation.tools).toEqual(first.tools);
    expect(JSON.stringify(continuation.input)).toContain("Core downtime during tool lookup");
    socket.created("r2", "r1");
    socket.finished("r2", "done");
    await run;
    expect(retained).toEqual([steer]);
    expect(hasText(agent, "correction")).toBe(true);
  });

  test("returns tool results once on the same socket despite repeated pending notifications", async () => {
    let calls = 0;
    const toolStarted = Promise.withResolvers<void>();
    const toolFinished = Promise.withResolvers<string>();
    const { socket, agent, retained } = fixture({
      tools: {
        lookup: tool({
          inputSchema: z.object({}),
          execute: async () => {
            calls++;
            toolStarted.resolve();
            return await toolFinished.promise;
          },
        }),
      },
    });
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    const id = agent.steer("correction");
    await socket.nextSend();
    socket.accepted("r1");
    socket.finished("r1", "", false, [
      { type: "function_call", id: "fc1", call_id: "call1", name: "lookup", arguments: "{}" },
    ]);
    await toolStarted.promise;
    const pending = {
      type: "response.steer.pending",
      steer: { id: "s1", previous_response_id: "r1" },
      required_input: [{ type: "function_call_output", call_id: "call1" }],
    };
    socket.emit(pending);
    toolFinished.resolve("saved result");
    const continuation = await socket.nextSend();
    expect(continuation).toMatchObject({
      type: "response.create",
      model: "gpt-6-astra",
      previous_response_id: "r1",
      input: [
        { type: "function_call_output", call_id: "call1", output: JSON.stringify("saved result") },
      ],
    });
    socket.emit(pending);
    socket.emit(pending);
    socket.created("r2", "r1");
    socket.finished("r2", "done");
    await run;
    expect(calls).toBe(1);
    expect(socket.sent).toHaveLength(3);
    expect(retained).toEqual([id]);
  });

  for (const accepted of [false, true])
    test(`disconnect ${accepted ? "after acceptance" : "before acknowledgement"} preserves uncertain input`, async () => {
      const { socket, agent, retained, observed } = fixture();
      const run = settledError(agent.prompt("question"));
      await socket.nextSend();
      socket.created("r1");
      const id = agent.steer("correction");
      await socket.nextSend();
      if (accepted) {
        socket.accepted("r1");
        await observed("delivery");
      }
      socket.events.push(Result.err(unavailable("disconnected", "reconcile")));
      const error = await run;
      expect(error).toBeInstanceOf(AgentAdapterFailure);
      expect(retained).toEqual([]);
      expect(agent.getQueuedSteeringIds()).toEqual([id]);
      expect(hasText(agent, "correction")).toBe(false);
      expect(socket.sent).toHaveLength(2);
    });
  for (const transport of ["auto", "websocket"] as const)
    test(`${transport} only permits configured fallback before connection establishment`, async () => {
      let fallbackStarts = 0;
      const fallback = boundaryFallback(
        [
          {
            type: "history-commit",
            inputIds: [],
            messages: [{ role: "assistant", content: "fallback answer" }],
          },
          { type: "terminal", outcome: { status: "completed" } },
        ],
        {
          start() {
            fallbackStarts++;
            return Result.ok(undefined);
          },
        },
      );
      const error = unavailable("upgrade rejected");
      const { diagnostics, logs } = diagnosticFixture();
      const { agent } = fixture(
        {},
        { diagnostics, transport, fallback, connect: async () => Result.err(error) },
      );
      const outcome = await agent.prompt("question").then(
        () => "completed",
        (failure: unknown) => failure,
      );
      expect(fallbackStarts).toBe(transport === "auto" ? 1 : 0);
      const fallbackLogs = logs.filter((log) => log.event === "execution.fallback");
      expect(fallbackLogs).toHaveLength(transport === "auto" ? 1 : 0);
      if (transport === "auto")
        expect(fallbackLogs[0]).toMatchObject({
          level: "warn",
          fields: {
            reason: "unavailable",
            replaySafety: "safe",
            transport: "sse",
            steering: "boundary",
            requestId: "request-test",
            sessionId: "session-test",
            attemptId: expect.any(String),
          },
        });
      if (transport === "auto")
        expect(agent.state.messages.at(-1)?.content).toBe("fallback answer");
      else expect(outcome).toBe(error);
    });

  test("changed tool authority sends steering at a fresh explicit boundary", async () => {
    const { socket, agent, observed, retained } = fixture({
      tools: {
        original: tool({ inputSchema: z.object({}), execute: () => "original" }),
        refreshed: tool({ inputSchema: z.object({}), execute: () => "refreshed" }),
      },
      beforeStep({ step }) {
        if (step === 2) agent.setActiveTools(new Set(["refreshed"]));
      },
    });
    agent.setActiveTools(new Set(["original"]));
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    const id = agent.steer("correction");
    const delivery = await observed("delivery");
    expect(delivery).toMatchObject({ status: "returned", inputIds: [id] });
    expect(socket.sent).toHaveLength(1);
    socket.finished("r1", "parent");
    const continuation = await socket.nextSend();
    expect(continuation.type).toBe("response.create");
    expect(continuation.tools).toMatchObject([{ name: "refreshed" }]);
    expect(JSON.stringify(continuation.input)).toContain("correction");
    socket.created("r2");
    socket.finished("r2", "done");
    await run;
    expect(retained).toEqual([id]);
  });

  test("does not retry a transmitted response through fallback after disconnect", async () => {
    let fallbackStarts = 0;
    const fallback: AgentAdapter<AgentExecutionHost> = {
      createExecution() {
        fallbackStarts++;
        throw new Error("Unexpected fallback after send");
      },
    };
    const { socket, agent } = fixture({}, { transport: "auto", fallback });
    const run = settledError(agent.prompt("question"));
    await socket.nextSend();
    socket.events.push(Result.err(unavailable("lost after send", "reconcile")));
    expect(await run).toBeInstanceOf(AgentAdapterFailure);
    expect(fallbackStarts).toBe(0);
    expect(socket.sent).toHaveLength(1);
  });

  describe("a run with many responses", () => {
    async function runSteps(steps: number) {
      const requests: WeakRef<object>[] = [];
      const seenSteps: number[] = [];
      const { agent, socket } = fixture(
        {
          tools: { lookup: tool({ inputSchema: z.object({}), execute: () => "found" }) },
          beforeStep: ({ step }) => {
            seenSteps.push(step);
          },
        },
        {
          requestCodec: {
            ...openAIRequestCodec,
            request: async (input) =>
              (await openAIRequestCodec.request(input)).map((request) => {
                requests.push(new WeakRef(request));
                return request;
              }),
          },
        },
      );
      const run = settledError(agent.prompt("question"));
      await socket.nextSend();
      for (let step = 1; step <= steps; step++) {
        socket.created(`r${step}`);
        socket.finished(`r${step}`, "", false, [
          {
            type: "function_call",
            id: `f${step}`,
            call_id: `c${step}`,
            name: "lookup",
            arguments: "{}",
          },
        ]);
        await socket.nextSend();
      }
      return { socket, run, requests, seenSteps };
    }

    test("releases the requests of older responses", async () => {
      const { socket, run, requests, seenSteps } = await runSteps(20);
      Bun.gc(true);
      expect(requests.filter((request) => request.deref()).length).toBeLessThan(10);
      socket.created("last");
      socket.finished("last", "done");
      expect(await run).toBeUndefined();
      expect(seenSteps).toEqual(Array.from({ length: 21 }, (_, index) => index + 1));
    });

    test("ignores a repeated completion of an older response", async () => {
      const { socket, run } = await runSteps(3);
      socket.finished("r1", "again");
      socket.created("last");
      socket.finished("last", "done");
      expect(await run).toBeUndefined();
    });

    test.each([
      {
        event: {
          type: "response.steer.pending",
          steer: { id: "s1", previous_response_id: "r1" },
          required_input: [{ type: "function_call_output", call_id: "c1" }],
        },
        message: "Steering notification references an unknown response",
      },
      {
        event: { type: "response.created", response: { id: "r1", status: "in_progress" } },
        message: "OpenAI repeated a response creation",
      },
    ])("fails on a late $event.type of an older response", async ({ event, message }) => {
      const { socket, run } = await runSteps(3);
      socket.emit(
        "response" in event ? { ...event, response: { ...event.response, output: [] } } : event,
      );
      expect(await run).toMatchObject({ reason: "protocol", message });
    });
  });

  describe("a socket that closes because the request is too large", () => {
    const tooLarge = () =>
      Result.err(
        new AgentAdapterFailure({
          reason: "unavailable",
          message: "message too large",
          replaySafety: "reconcile",
          messageTooLarge: true,
        }),
      );
    function oversizedFixture(transport: "auto" | "websocket") {
      const fallbackPrompts: string[] = [];
      let toolRuns = 0;
      const fallback = sseFallback((prompt) => fallbackPrompts.push(prompt));
      const { agent, socket, retained } = fixture(
        {
          tools: {
            measure: tool({
              inputSchema: z.object({}),
              execute: () => {
                toolRuns++;
                return "measured 42";
              },
            }),
          },
        },
        { transport, fallback },
      );
      const run = settledError(agent.prompt("question"));
      const reachContinuation = async () => {
        await socket.nextSend();
        socket.created("r1");
        socket.finished("r1", "", false, [
          { type: "function_call", id: "f1", call_id: "c1", name: "measure", arguments: "{}" },
        ]);
        await socket.nextSend();
      };
      return {
        agent,
        socket,
        retained,
        run,
        fallbackPrompts,
        toolRuns: () => toolRuns,
        reachContinuation,
      };
    }

    test("rechecks dispatch before repeating an unread first request over SSE", async () => {
      const { agent, socket, run, fallbackPrompts } = oversizedFixture("auto");
      let rejected = false;
      let attempts = 0;
      agent.subscribe((event) => {
        if (event.type !== "model_request_sent") return;
        attempts++;
        if (rejected) throw new Error("the reminder expired before SSE fallback");
      });
      await socket.nextSend();
      rejected = true;
      socket.events.push(tooLarge());
      expect(await run).toBeDefined();
      expect(attempts).toBe(2);
      expect(fallbackPrompts).toEqual([]);
    });

    test("repeats the first request over SSE", async () => {
      const { agent, socket, run, fallbackPrompts } = oversizedFixture("auto");
      await socket.nextSend();
      socket.events.push(tooLarge());
      expect(await run).toBeUndefined();
      expect(fallbackPrompts).toHaveLength(1);
      expect(socket.sent).toHaveLength(1);
      expect(agent.state.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    });

    test("repeats a later request over SSE without running its tools again", async () => {
      const { agent, socket, retained, run, fallbackPrompts, toolRuns, reachContinuation } =
        oversizedFixture("auto");
      await reachContinuation();
      const id = agent.steer("correction");
      socket.events.push(tooLarge());
      expect(await run).toBeUndefined();
      expect(toolRuns()).toBe(1);
      expect(socket.sent).toHaveLength(2);
      expect(fallbackPrompts[0]).toContain("measured 42");
      expect(fallbackPrompts.at(-1)).toContain("correction");
      expect(retained).toEqual([id]);
      expect(agent.state.messages.filter((message) => message.role === "tool")).toHaveLength(1);
    });

    test.each([
      { event: { type: "response.created", response: { id: "r2", status: "in_progress" } } },
      { event: { type: "response.queued", response: { id: "r2", status: "queued" } } },
    ])("does not repeat a request after $event.type", async ({ event }) => {
      const { socket, run, fallbackPrompts, reachContinuation } = oversizedFixture("auto");
      await reachContinuation();
      socket.emit({ ...event, response: { ...event.response, output: [] } });
      socket.events.push(tooLarge());
      expect(await run).toMatchObject({ message: "message too large" });
      expect(fallbackPrompts).toEqual([]);
      expect(socket.sent).toHaveLength(2);
    });

    test("does not repeat a request when only WebSocket is allowed", async () => {
      const { socket, run, fallbackPrompts } = oversizedFixture("websocket");
      await socket.nextSend();
      socket.events.push(tooLarge());
      expect(await run).toMatchObject({ message: "message too large" });
      expect(fallbackPrompts).toEqual([]);
    });
  });

  test("accounts response usage once when a completed event is repeated while steering is pending", async () => {
    const { socket, agent, observed } = fixture();
    const usage: number[] = [];
    const contexts: Array<number | undefined> = [];
    agent.subscribe((event) => {
      if (event.type === "model_usage") contexts.push(event.responses.at(-1)?.inputTokens);
      if (event.type === "agent_end") usage.push(event.totalUsage?.totalTokens ?? 0);
    });
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    agent.steer("correction");
    await socket.nextSend();
    socket.accepted("r1");
    const completed = {
      type: "response.completed",
      response: {
        id: "r1",
        status: "completed",
        output: [
          {
            type: "message",
            id: "m1",
            role: "assistant",
            content: [{ type: "output_text", text: "parent" }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    };
    socket.emit(completed);
    await observed("history-commit");
    socket.emit(completed);
    socket.created("r2", "r1");
    socket.emit({
      type: "response.completed",
      response: {
        id: "r2",
        status: "completed",
        output: [
          {
            type: "message",
            id: "m2",
            role: "assistant",
            content: [{ type: "output_text", text: "done" }],
          },
        ],
        usage: { input_tokens: 20, output_tokens: 7, total_tokens: 27 },
      },
    });
    await run;
    expect(usage).toEqual([42]);
    expect(contexts).toEqual([10, 20]);
  });

  test("reports an unknown context when the last response has no usage", async () => {
    const { socket, agent } = fixture();
    const contexts: Array<number | undefined> = [];
    agent.subscribe((event) => {
      if (event.type === "model_usage") contexts.push(event.responses.at(-1)?.inputTokens);
    });
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    socket.finished("r1", "Done");
    await run;
    expect(contexts).toEqual([undefined]);
  });

  test("fails an uncorrelated steering acceptance without acknowledging the local input", async () => {
    const { socket, agent, retained } = fixture();
    const run = settledError(agent.prompt("question"));
    await socket.nextSend();
    socket.created("r1");
    const id = agent.steer("correction");
    await socket.nextSend();
    socket.accepted("wrong-parent");
    expect(await run).toBeInstanceOf(AgentAdapterFailure);
    expect(retained).toEqual([]);
    expect(agent.getQueuedSteeringIds()).toEqual([id]);
  });

  test("cancellation waits for tool cleanup and preserves a completed text block", async () => {
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    const { socket, agent, observed, checkpoints } = fixture({
      tools: {
        slow: tool({
          inputSchema: z.object({}),
          execute: async (_input, { abortSignal }) => {
            started.resolve();
            abortSignal?.addEventListener("abort", () => aborted.resolve(), { once: true });
            return await release.promise;
          },
        }),
      },
    });
    const reported: number[] = [];
    agent.subscribe((event) => {
      if (event.type === "model_usage")
        reported.push(...event.responses.map((usage) => usage.inputTokens ?? 0));
    });
    let completed = false;
    const run = agent.prompt("question").then(() => {
      completed = true;
    });
    await socket.nextSend();
    socket.created("r1");
    const text = {
      type: "message",
      id: "m1",
      role: "assistant",
      content: [{ type: "output_text", text: "complete block" }],
    };
    socket.emit({ type: "response.output_item.done", item: text });
    await observed("history-checkpoint");
    socket.emit({
      type: "response.completed",
      response: {
        id: "r1",
        status: "completed",
        output: [
          text,
          { type: "function_call", id: "fc1", call_id: "call1", name: "slow", arguments: "{}" },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    });
    await started.promise;
    expect(reported).toEqual([10]);
    expect(checkpoints.at(-1)?.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text" }, { type: "tool-call", toolCallId: "call1" }],
    });
    agent.cancel();
    await aborted.promise;
    expect(completed).toBe(false);
    release.resolve("discarded on cancel");
    await run;
    expect(JSON.stringify(agent.state.messages)).toContain("complete block");
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "tool",
      content: [{ toolCallId: "call1", output: { type: "error-text" } }],
    });
    expect(JSON.stringify(agent.state.messages)).not.toContain("discarded on cancel");
    const before = JSON.stringify(agent.state.messages);
    socket.created("stale");
    socket.finished("stale", "late callback");
    expect(JSON.stringify(agent.state.messages)).toBe(before);
  });

  test("cancellation keeps a completed sibling tool exchange while another tool is pending", async () => {
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    const { socket, agent, observed } = fixture({
      tools: {
        fast: tool({ inputSchema: z.object({}), execute: () => "retained result" }),
        slow: tool({
          inputSchema: z.object({}),
          execute: async (_input, { abortSignal }) => {
            started.resolve();
            abortSignal?.addEventListener("abort", () => aborted.resolve(), { once: true });
            return await release.promise;
          },
        }),
      },
    });
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    socket.finished("r1", "", false, [
      { type: "function_call", id: "fc-fast", call_id: "fast-call", name: "fast", arguments: "{}" },
      { type: "function_call", id: "fc-slow", call_id: "slow-call", name: "slow", arguments: "{}" },
    ]);
    await started.promise;
    while (true) {
      const checkpoint = await observed("history-checkpoint");
      if (
        checkpoint.type === "history-checkpoint" &&
        JSON.stringify(checkpoint.messages).includes("retained result")
      )
        break;
    }
    agent.cancel();
    await aborted.promise;
    release.resolve("discarded");
    await run;
    const history = JSON.stringify(agent.state.messages);
    expect(history).toContain("retained result");
    expect(history).toContain("fast-call");
    expect(history).not.toContain("discarded");
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "tool",
      content: [{ toolCallId: "slow-call", output: { type: "error-text" } }],
    });
  });

  test("records the request that a chaining transport sent, including its full retry", async () => {
    const socket = new SocketFixture();
    const transport = createResponsesTransport({
      pool: createOpenAIResponsesConnectionPool({ connect: () => async () => Result.ok(socket) }),
    });
    const { agent } = fixture(
      {
        debug: { captureModelViewMessages: true },
        tools: { lookup: tool({ inputSchema: z.object({}), execute: () => "answer" }) },
      },
      {
        connect: (signal) =>
          transport.connect(
            {
              baseUrl: "https://example.com/v1",
              requestUrl: new URL("https://example.com/v1/responses"),
              websocketUrl: "wss://example.com/v1/responses",
              headers: {},
              mode: "websocket",
            },
            signal,
          ),
      },
    );
    const run = agent.prompt("question");
    const first = await socket.nextSend();
    expect(agent.getLatestModelView()?.wireContext).toMatchObject({
      usedPreviousResponseId: false,
      sentItemCount: first.input.length,
    });
    socket.created("r1");
    socket.finished("r1", "", false, [
      { type: "function_call", id: "fc", call_id: "call", name: "lookup", arguments: "{}" },
    ]);
    const chained = await socket.nextSend();
    expect(chained).toMatchObject({ previous_response_id: "r1" });
    expect(chained.input).toHaveLength(1);
    expect(agent.getLatestModelView()?.wireContext).toMatchObject({
      usedPreviousResponseId: true,
      sentItemCount: 1,
    });
    socket.emit({
      type: "error",
      error: { code: "previous_response_not_found", message: "Previous response was not found" },
    });
    const retried = await socket.nextSend();
    expect(retried.previous_response_id).toBeUndefined();
    expect(agent.getLatestModelView()?.wireContext).toMatchObject({
      usedPreviousResponseId: false,
      sentItemCount: retried.input.length,
    });
    socket.created("r2");
    socket.finished("r2", "done");
    await run;
    transport.close();
  });

  test("fails after too many turns in a row that reach the output limit", async () => {
    const { socket, agent } = fixture();
    const run = agent.prompt("question");
    const failed = expect(run).rejects.toThrow("limit of its output 4 times");
    for (let turn = 0; turn <= MAX_LENGTH_RECOVERIES; turn += 1) {
      await socket.nextSend();
      socket.created(`r${turn}`, turn > 0 ? `r${turn - 1}` : undefined);
      socket.emit({
        type: "response.incomplete",
        response: {
          id: `r${turn}`,
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [
            {
              type: "message",
              id: `m${turn}`,
              role: "assistant",
              content: [{ type: "output_text", text: `part ${turn}` }],
            },
          ],
        },
      });
    }
    await failed;
    expect(socket.sent).toHaveLength(MAX_LENGTH_RECOVERIES + 1);
  });

  test("recovers from a length limit through an explicit continuation", async () => {
    const { socket, agent } = fixture();
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    const output = [
      {
        type: "message",
        id: "m1",
        role: "assistant",
        content: [{ type: "output_text", text: "partial completed answer" }],
      },
    ];
    socket.emit({
      type: "response.incomplete",
      response: {
        id: "r1",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output,
      },
    });
    const continuation = await socket.nextSend();
    expect(continuation).toMatchObject({ type: "response.create", previous_response_id: "r1" });
    expect(JSON.stringify(continuation.input)).toContain("Continue");
    socket.created("r2", "r1");
    socket.finished("r2", "finished");
    await run;
  });

  test("controls accepted during connection establishment survive automatic SSE fallback", async () => {
    const connecting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fallback = sseFallback();
    const { agent, socket, retained } = fixture(
      {},
      {
        transport: "auto",
        fallback,
        connect: async () => {
          connecting.resolve();
          await release.promise;
          return Result.err(unavailable("upgrade refused"));
        },
      },
    );
    const run = agent.prompt("question");
    await connecting.promise;
    const id = agent.steer("early correction");
    release.resolve();
    await run;
    expect(
      agent.state.messages.filter(
        (message) => message.role === "user" && message.content === "early correction",
      ),
    ).toHaveLength(1);
    expect(retained).toEqual([id]);
    expect(socket.sent).toHaveLength(0);
  });

  test("conversation-bound boundary steering does not resend stored assistant items or add a previous response ID", async () => {
    const { socket, agent } = fixture({
      providerOptions: { openai: { conversation: "conversation" } },
    });
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    agent.steer("next instruction");
    socket.finished("r1", "stored answer");
    const next = await socket.nextSend();
    expect(next.conversation).toBe("conversation");
    expect(next.previous_response_id).toBeUndefined();
    expect(JSON.stringify(next.input)).not.toContain("r1-message");
    expect(JSON.stringify(next.input)).not.toContain("stored answer");
    expect(JSON.stringify(next.input)).toContain("next instruction");
    socket.created("r2");
    socket.finished("r2", "done");
    await run;
  });

  test("steering during an explicit continuation waits for that response creation", async () => {
    const inputQueued = Promise.withResolvers<void>();
    const { diagnostics } = diagnosticFixture(undefined, (event) => {
      if (event === "execution.input_queued") inputQueued.resolve();
    });
    const { socket, agent } = fixture(
      { tools: { lookup: tool({ inputSchema: z.object({}), execute: () => "answer" }) } },
      { diagnostics },
    );
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    socket.finished("r1", "", false, [
      { type: "function_call", id: "fc", call_id: "call", name: "lookup", arguments: "{}" },
    ]);
    await socket.nextSend();
    agent.steer("new correction");
    await inputQueued.promise;
    socket.created("r2", "r1");
    expect(await socket.nextSend()).toMatchObject({
      type: "response.steer",
      previous_response_id: "r2",
    });
    socket.accepted("r2");
    socket.finished("r2", "parent", true);
    socket.created("r3", "r2");
    socket.finished("r3", "done");
    await run;
  });

  test("a failed accepted steer waits for the already transmitted tool successor", async () => {
    const { socket, agent, observed } = fixture({
      tools: { lookup: tool({ inputSchema: z.object({}), execute: () => "answer" }) },
    });
    agent.setSteeringMode("all");
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    agent.steer("returned correction");
    await socket.nextSend();
    socket.accepted("r1");
    const notice = buildGeneratedMessage({
      kind: "restart_notice",
      id: "pending",
      content: "Verify the pending action.",
    });
    agent.setDecorateRequestPayload((messages) => [...messages, notice]);
    socket.finished("r1", "", false, [
      { type: "function_call", id: "fc", call_id: "call", name: "lookup", arguments: "{}" },
    ]);
    expect(JSON.stringify((await socket.nextSend()).input)).toContain("Verify the pending action.");
    agent.setDecorateRequestPayload(undefined);
    agent.steer("later correction");
    socket.emit({
      type: "response.steer.failed",
      steer: { id: "s1", previous_response_id: "r1" },
      error: { message: "cannot apply" },
    });
    while (true) {
      const event = await observed("delivery");
      if (event.type === "delivery" && event.status === "returned") break;
    }
    expect(socket.sent).toHaveLength(3);
    socket.created("r2", "r1");
    socket.finished("r2", "tool successor");
    const replay = await socket.nextSend();
    expect(replay.type).toBe("response.create");
    expect(JSON.stringify(replay.input)).toContain("returned correction");
    expect(JSON.stringify(replay.input)).toContain("later correction");
    socket.created("r3", "r2");
    socket.finished("r3", "done");
    await run;
    expect(socket.sent.filter((request) => request.type === "response.create")).toHaveLength(3);
    expect(
      agent.state.messages.filter((message) => generatedMessageMetadata(message)?.id === "pending"),
    ).toHaveLength(1);
  });

  test("a control admitted during socket cleanup runs once on a fresh attempt", async () => {
    const first = new SocketFixture();
    const second = new SocketFixture();
    let connections = 0;
    const { agent, retained } = fixture(
      {},
      { connect: async () => Result.ok(connections++ === 0 ? first : second) },
    );
    let inputId: string | undefined;
    first.onClose = () => {
      inputId = agent.steer("late correction");
    };
    const run = agent.prompt("question");
    await first.nextSend();
    first.created("r1");
    first.finished("r1", "first answer");
    const request = await Promise.race([
      second.nextSend(),
      run.then(() => {
        throw new Error("Run completed before executing late input");
      }),
    ]);
    expect(JSON.stringify(request.input)).toContain("late correction");
    second.created("r2");
    second.finished("r2", "late answer");
    await run;
    expect(connections).toBe(2);
    expect(retained).toEqual([inputId!]);
    expect(
      agent.state.messages.filter(
        (message) => message.role === "user" && message.content === "late correction",
      ),
    ).toHaveLength(1);
  });

  test("invalid tool arguments produce a host error while valid sibling calls still execute", async () => {
    const executed: string[] = [];
    const { socket, agent } = fixture({
      tools: {
        lookup: tool({
          inputSchema: z.object({ query: z.string() }),
          execute: ({ query }) => {
            executed.push(query);
            return "valid sibling result";
          },
        }),
      },
    });
    const run = agent.prompt("question");
    await socket.nextSend();
    socket.created("r1");
    socket.finished("r1", "", false, [
      {
        type: "function_call",
        id: "bad-fc",
        call_id: "bad-call",
        name: "lookup",
        arguments: "not-json",
      },
      {
        type: "function_call",
        id: "good-fc",
        call_id: "good-call",
        name: "lookup",
        arguments: '{"query":"valid"}',
      },
    ]);
    const continuation = await socket.nextSend();
    expect(executed).toEqual(["valid"]);
    expect(continuation.previous_response_id).toBe("r1");
    expect(JSON.stringify(continuation.input)).toContain("bad-call");
    expect(JSON.stringify(continuation.input)).toContain("valid sibling result");
    socket.created("r2", "r1");
    socket.finished("r2", "done");
    await run;
    const results = agent.state.messages
      .filter((message) => message.role === "tool")
      .flatMap((message) => message.content);
    const invalid = results.find(
      (part) => part.type === "tool-result" && part.toolCallId === "bad-call",
    );
    expect(invalid).toMatchObject({ type: "tool-result", output: { type: "error-text" } });
    expect(socket.sent).toHaveLength(2);
  });

  test("reports a delegated fallback disposal failure instead of clean retirement", async () => {
    const failure = unavailable("fallback cleanup failed", "reconcile");
    const fallback = boundaryFallback([{ type: "terminal", outcome: { status: "completed" } }], {
      dispose: async () => Result.err(failure),
    });
    const { agent } = fixture(
      {},
      {
        transport: "auto",
        fallback,
        connect: async () => Result.err(unavailable("upgrade refused")),
      },
    );
    expect(await settledError(agent.prompt("question"))).toBe(failure);
  });
});

describe("native deferred tool loading", () => {
  test("search loads schemas through history while local authority and the request prefix stay stable", async () => {
    const selected = new Set(["find_tools"]);
    let calls = 0;
    const { agent, socket } = fixture({
      deferredToolNames: () => ["mcp_echo"],
      tools: {
        find_tools: tool({
          description: "Search deferred tools",
          inputSchema: z.object({ query: z.string() }),
          execute: () => {
            selected.add("mcp_echo");
            return { matches: [{ name: "mcp_echo" }] };
          },
        }),
        mcp_echo: tool({
          description: "Echo",
          inputSchema: z.object({ text: z.string() }),
          execute: ({ text }) => {
            calls++;
            return text;
          },
        }),
      },
      beforeStep: () => agent.setActiveTools(selected),
    });
    const run = agent.prompt("Find echo and use it");
    const first = await socket.nextSend();
    expect(first.tools).toEqual([
      expect.objectContaining({ type: "tool_search", execution: "client" }),
    ]);
    socket.created("search-response");
    socket.finished("search-response", "", false, [
      {
        type: "tool_search_call",
        id: "search-item",
        call_id: "search-call",
        execution: "client",
        status: "completed",
        arguments: { query: "echo" },
      },
    ]);
    const second = await socket.nextSend();
    expect(second.tools).toEqual(first.tools);
    expect(second.input).toContainEqual(
      expect.objectContaining({
        type: "tool_search_output",
        call_id: "search-call",
        tools: [
          expect.objectContaining({ type: "function", name: "mcp_echo", defer_loading: true }),
        ],
      }),
    );
    socket.created("echo-response");
    socket.finished("echo-response", "", false, [
      {
        type: "function_call",
        id: "echo-item",
        call_id: "echo-call",
        name: "mcp_echo",
        arguments: '{"text":"hello"}',
      },
    ]);
    const third = await socket.nextSend();
    expect(third.tools).toEqual(first.tools);
    expect(calls).toBe(1);
    socket.created("final-response");
    socket.finished("final-response", "done");
    await run;
    const result = agent.state.messages.find(
      (message) =>
        message.role === "tool" &&
        message.content.some(
          (part) => part.type === "tool-result" && part.toolCallId === "search-call",
        ),
    );
    expect(result).toMatchObject({
      content: [
        expect.objectContaining({
          providerOptions: {
            openai: {
              toolSearchTools: [expect.objectContaining({ name: "mcp_echo" })],
            },
          },
        }),
      ],
    });
  });

  test("unselected calls do not gain execution authority from the local catalog", async () => {
    let calls = 0;
    const { agent, socket } = fixture({
      deferredToolNames: () => ["hidden"],
      tools: {
        find_tools: tool({ inputSchema: z.object({}), execute: () => ({ matches: [] }) }),
        hidden: tool({
          inputSchema: z.object({}),
          execute: () => {
            calls++;
            return "bad";
          },
        }),
      },
    });
    agent.setActiveTools(new Set(["find_tools"]));
    const run = agent.prompt("test");
    await socket.nextSend();
    socket.created("r1");
    socket.finished("r1", "", false, [
      { type: "function_call", id: "i", call_id: "c", name: "hidden", arguments: "{}" },
    ]);
    await socket.nextSend();
    expect(calls).toBe(0);
    socket.created("r2");
    socket.finished("r2", "done");
    await run;
  });
});

test("accepted steering across a delayed search refreshes authority and returns native search output", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const selected = new Set(["find_tools"]);
  let calls = 0;
  const { agent, socket } = fixture({
    deferredToolNames: () => ["mcp_echo"],
    tools: {
      find_tools: tool({
        inputSchema: z.object({ query: z.string() }),
        execute: async () => {
          started.resolve();
          await release.promise;
          selected.add("mcp_echo");
          return { matches: [{ name: "mcp_echo" }] };
        },
      }),
      mcp_echo: tool({
        inputSchema: z.object({}),
        execute: () => {
          calls++;
          return "hello";
        },
      }),
    },
    beforeStep: () => agent.setActiveTools(selected),
  });
  const run = agent.prompt("Find echo");
  const first = await socket.nextSend();
  socket.created("r1");
  agent.steer("Use the result");
  expect((await socket.nextSend()).type).toBe("response.steer");
  socket.accepted("r1");
  socket.finished("r1", "", true, [
    {
      type: "tool_search_call",
      id: "search",
      call_id: "s1",
      execution: "client",
      status: "completed",
      arguments: { query: "echo" },
    },
  ]);
  await started.promise;
  socket.emit({
    type: "response.steer.pending",
    steer: { id: "s1", previous_response_id: "r1" },
    required_input: [{ type: "tool_search_output", call_id: "s1" }],
  });
  release.resolve();
  const continuation = await socket.nextSend();
  expect(continuation.tools).toEqual(first.tools);
  expect(continuation.input).toContainEqual(
    expect.objectContaining({ type: "tool_search_output", call_id: "s1" }),
  );
  socket.created("r2", "r1");
  socket.finished("r2", "", false, [
    { type: "function_call", id: "echo", call_id: "e1", name: "mcp_echo", arguments: "{}" },
  ]);
  await socket.nextSend();
  expect(calls).toBe(1);
  socket.created("r3");
  socket.finished("r3", "done");
  await run;
  expect(hasText(agent, "Use the result")).toBe(true);
});

test("inherited native seed is committed to canonical history and remains stable on the next step", async () => {
  const { agent, socket } = fixture({
    deferredToolNames: () => ["echo"],
    tools: {
      find_tools: tool({ inputSchema: z.object({}), execute: () => ({ matches: [] }) }),
      echo: tool({ inputSchema: z.object({}), execute: () => "echo" }),
    },
  });
  agent.setActiveTools(new Set(["find_tools", "echo"]));
  const run = agent.prompt("Resume");
  const first = await socket.nextSend();
  expect(first.input).toContainEqual(expect.objectContaining({ type: "additional_tools" }));
  expect(agent.state.messages[0]?.providerOptions?.openai?.toolSearchSeed).toBeDefined();
  socket.created("r1");
  socket.finished("r1", "", false, [
    { type: "function_call", id: "echo", call_id: "e1", name: "echo", arguments: "{}" },
  ]);
  const second = await socket.nextSend();
  expect(second.tools).toEqual(first.tools);
  socket.created("r2");
  socket.finished("r2", "done");
  await run;
  expect(agent.state.messages[0]?.providerOptions?.openai?.toolSearchSeed).toBeDefined();
});

test("native search snapshots use original results even when the model view is truncated", async () => {
  const selected = new Set(["find_tools"]);
  const { agent, socket } = fixture({
    deferredToolNames: () => ["echo"],
    tools: {
      find_tools: tool({
        inputSchema: z.object({}),
        execute: () => {
          selected.add("echo");
          return { matches: [{ name: "echo" }] };
        },
      }),
      echo: tool({ inputSchema: z.object({}), execute: () => "echo" }),
    },
    beforeStep: () => agent.setActiveTools(selected),
    normalizeToolResultOutput: async () => ({ type: "text", value: "Truncated; see artifact" }),
  });
  const run = agent.prompt("Search");
  const first = await socket.nextSend();
  socket.created("r1");
  socket.finished("r1", "", false, [
    {
      type: "tool_search_call",
      id: "i",
      call_id: "s",
      execution: "client",
      status: "completed",
      arguments: {},
    },
  ]);
  const next = await socket.nextSend();
  expect(next.tools).toEqual(first.tools);
  expect(next.input).toContainEqual(
    expect.objectContaining({
      type: "tool_search_output",
      tools: [expect.objectContaining({ name: "echo" })],
    }),
  );
  expect(next.input).not.toContainEqual(expect.objectContaining({ type: "additional_tools" }));
  socket.created("r2");
  socket.finished("r2", "done");
  await run;
});

test("native calls run reads after side effects and mutations alone", async () => {
  const first = Promise.withResolvers<void>();
  const bothStarted = Promise.withResolvers<void>();
  const patch = Promise.withResolvers<void>();
  const patchStarted = Promise.withResolvers<void>();
  const starts: string[] = [];
  const bash = Promise.withResolvers<void>();
  const bashStarted = Promise.withResolvers<void>();
  const names = ["read", "grep", "bash", "read", "patch", "read"];
  const tools = Object.fromEntries(
    [...new Set(names)].map((name) => [
      name,
      tool({
        inputSchema: z.object({}),
        execute: async (_, { toolCallId }) => {
          starts.push(toolCallId);
          if (starts.length === 2) bothStarted.resolve();
          if (toolCallId === "0" || toolCallId === "1") await first.promise;
          if (name === "bash") {
            bashStarted.resolve();
            await bash.promise;
            starts.push("2:end");
          }
          if (name === "patch") {
            patchStarted.resolve();
            await patch.promise;
          }
          return toolCallId;
        },
      }),
    ]),
  );
  const { socket, agent } = fixture({ tools });
  const run = agent.prompt("run tools");
  await socket.nextSend();
  socket.created("r1");
  socket.finished(
    "r1",
    "",
    false,
    names.map((name, index) => ({
      type: "function_call",
      id: `fc${index}`,
      call_id: String(index),
      name,
      arguments: "{}",
    })),
  );
  await bothStarted.promise;
  expect(starts).toEqual(["0", "1"]);
  first.resolve();
  await bashStarted.promise;
  expect(starts).toEqual(["0", "1", "2"]);
  bash.resolve();
  await patchStarted.promise;
  expect(starts).toEqual(["0", "1", "2", "2:end", "3", "4"]);
  patch.resolve();
  const continuation = await socket.nextSend();
  expect(starts).toEqual(["0", "1", "2", "2:end", "3", "4", "5"]);
  expect(continuation.input).toEqual(
    names.map((_, index) => ({
      type: "function_call_output",
      call_id: String(index),
      output: JSON.stringify(String(index)),
    })),
  );
  socket.created("r2", "r1");
  socket.finished("r2", "done");
  await run;
});
