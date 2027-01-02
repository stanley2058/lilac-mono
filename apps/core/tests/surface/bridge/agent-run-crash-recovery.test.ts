import { createHash } from "node:crypto";
import { openAIResponseCodec } from "@stanley2058/lilac-agent/adapters/openai-responses/output";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createMemoryBlobStore, type BlobStore } from "@stanley2058/lilac-blob-storage";
import {
  AgentAdapterFailure,
  AiSdkPiAgent,
  type AiSdkPiAgentOptions,
} from "@stanley2058/lilac-agent";
import { OpenAIResponsesAgentAdapter } from "@stanley2058/lilac-agent/adapters/openai-responses/adapter";
import type { OpenAIResponsesSocket } from "@stanley2058/lilac-agent/adapters/openai-responses/socket";
import {
  createLilacBus,
  lilacEventTypes,
  outReqTopic,
  type StoredMessageV1,
} from "@stanley2058/lilac-event-bus";
import { TemporaryTranscriptStore } from "../../../../../packages/transcript/tests/helpers/migrated-transcript-db";
import { claudeRun, level1TextStep, scriptedModelConfig } from "./bus-agent-runner-test-support";
import { jsonSchema, tool, type ModelMessage, type ToolSet } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { Panic, Result, type Result as ResultType } from "better-result";

import { createInMemoryDeliveryBus } from "../../../../../packages/event-bus/tests/helpers/in-memory-delivery-bus";
import {
  SqliteAgentRunJournal,
  createAgentRunCheckpoint,
  type AgentRunJournal,
} from "@stanley2058/lilac-request-delivery/agent-run-journal";
import type { RetryClock } from "@stanley2058/lilac-utils/retry-temporary";
import type { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import { createUnheldRunRecovery } from "../../../src/runtime/unheld-agent-runs";
import { startBusAgentRunner } from "../../../src/surface/bridge/bus-agent-runner";
import type { NativeRunnerLifecycle } from "@stanley2058/lilac-surface-native/runner-port";
import {
  RequestDeliveryCoordinator,
  RequestDeliverySqliteFailure,
  SqliteRequestDeliveryStore,
  coreRequestDeliveryCodecs,
  createCoreRequestDeliveryAdmission,
  type AcceptedRequestDelivery,
  type CoreAcceptedRequestWork,
} from "@stanley2058/lilac-request-delivery";
import type { BuiltLevel1Toolset, CoreToolPluginManager } from "../../../src/plugins";
import {
  createStoredMessageIdentityProjectionV1,
  projectStoredMessagesV1,
} from "@stanley2058/lilac-transcript/stored-message-materialization";
import {
  joinAgentRunRecoveryHeads,
  removeFullyReconciledAgentRunTerminalHeads,
  selectAgentRunAcceptedRecovery,
} from "../../../src/runtime/agent-run-recovery";

import {
  TranscriptStoreSqliteDriverFailure,
  type TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";

import { McpImageCheckpointRegistry } from "@stanley2058/lilac-request-delivery/image-checkpoint";
import { persistBlobBackedAgentRunCheckpoint } from "@stanley2058/lilac-request-delivery/agent-run-checkpoint-persistence";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function resultValue<T, E extends Error>(result: Promise<ResultType<T, E>>): Promise<T> {
  return (await result).unwrap();
}

function zeroUsage() {
  return {
    inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 0, text: 0, reasoning: 0 },
  };
}

function textStep(text: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "text-start" as const, id: "text" },
        { type: "text-delta" as const, id: "text", delta: text },
        { type: "text-end" as const, id: "text" },
        {
          type: "finish" as const,
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: zeroUsage(),
        },
      ],
    }),
  };
}

function toolStep(toolCallId: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        {
          type: "tool-call" as const,
          toolCallId,
          toolName: "builtin",
          input: "{}",
        },
        {
          type: "finish" as const,
          finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
          usage: zeroUsage(),
        },
      ],
    }),
  };
}

function testToolset(onEffect: () => void): BuiltLevel1Toolset {
  const builtin = tool({
    inputSchema: jsonSchema<Record<string, never>>({
      type: "object",
      properties: {},
      additionalProperties: false,
    }),
    execute: () => {
      onEffect();
      return "effect-result";
    },
  });
  const findTools = tool({
    inputSchema: jsonSchema<Record<string, never>>({
      type: "object",
      properties: {},
      additionalProperties: false,
    }),
    execute: () => "none",
  });
  return {
    tools: { builtin, find_tools: findTools },
    specs: new Map(),
    contributionInfo: new Map(),
    directToolNames: new Set(["builtin", "find_tools"]),
    catalog: [],
    catalogMetadata: {},
    genericOutputNormalizerBypassTools: new Set(["builtin"]),
    aggregateOutputBudgetExemptTools: new Set(),
    release: async () => Result.ok(undefined),
  };
}

function pluginManager(toolset: BuiltLevel1Toolset): CoreToolPluginManager {
  return {
    init: async () => Result.ok(undefined),
    destroy: async () => Result.ok(undefined),
    reload: async () => Result.ok(undefined),
    ensureFresh: async () => Result.ok(undefined),
    getStatuses: () => [],
    getLevel2Tools: () => [],
    getLevel2ContributionInfo: () => new Map(),
    buildLevel1ToolsetResult: async () => Result.ok(toolset),
  };
}

type AcceptedInput = {
  readonly label: string;
  readonly requestId?: string;
  readonly sessionId?: string;
  readonly requestClient?: CoreAcceptedRequestWork["requestClient"];
  readonly queue?: CoreAcceptedRequestWork["data"]["queue"];
  readonly messages?: readonly StoredMessageV1[];
  readonly raw?: unknown;
};

const firstDeliveryAt = Date.now() - 1_000;

function acceptWork(
  store: SqliteRequestDeliveryStore<unknown, CoreAcceptedRequestWork, unknown>,
  input: AcceptedInput,
  order: number,
): AcceptedRequestDelivery<CoreAcceptedRequestWork> {
  const acceptedAt = firstDeliveryAt + order;
  const requestDeliveryId = crypto.randomUUID();
  const requestId = input.requestId ?? `github:crash:${input.label}`;
  const sessionId = input.sessionId ?? `session-${input.label}`;
  const requestClient = input.requestClient ?? "github";
  const headers = {
    request_id: requestId,
    session_id: sessionId,
    request_client: requestClient,
  };
  const data: CoreAcceptedRequestWork["data"] = {
    requestDeliveryId,
    queue: input.queue ?? "prompt",
    messages: [...(input.messages ?? [{ role: "user", content: input.label }])],
    ...(input.raw === undefined ? {} : { raw: input.raw }),
  };
  const work: CoreAcceptedRequestWork = {
    requestDeliveryId,
    requestId,
    sessionId,
    requestClient,
    headers,
    data,
  };
  store
    .prepare({
      requestDeliveryId,
      requestId,
      envelope: { headers, data },
      inputHandles: [],
      createdAt: acceptedAt,
    })
    .unwrap();
  return store
    .accept({
      requestDeliveryId,
      work,
      inputReferences: [],
      acceptedAt,
    })
    .unwrap().record;
}

function checkpoint(
  journal: SqliteAgentRunJournal,
  accepted: AcceptedRequestDelivery<CoreAcceptedRequestWork>,
  messages: readonly StoredMessageV1[],
  retainedRequestDeliveries: Parameters<
    typeof createAgentRunCheckpoint
  >[0]["retainedRequestDeliveries"] = [],
) {
  const opened = journal.openRun(accepted.work).unwrap();
  return journal
    .writeCheckpoint(opened, createAgentRunCheckpoint({ messages, retainedRequestDeliveries }))
    .unwrap();
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "lilac-agent-run-crash-"));
  directories.push(directory);
  const dbPath = join(directory, "request-delivery.db");
  const blobStore = await resultValue(createMemoryBlobStore());
  const store = new SqliteRequestDeliveryStore({
    dbPath,
    codecs: coreRequestDeliveryCodecs,
  });
  const journal = new SqliteAgentRunJournal({ dbPath });
  return { directory, dbPath, blobStore, store, journal };
}

type RecoveredRun = {
  readonly prompts: Map<string, ModelMessage[][]>;
  readonly order: string[];
  readonly runner: Awaited<ReturnType<typeof startBusAgentRunner>>;
  readonly store: SqliteRequestDeliveryStore<unknown, CoreAcceptedRequestWork, unknown>;
  readonly journal: SqliteAgentRunJournal;
  readonly bus: ReturnType<typeof createLilacBus>;
  readonly manager: CoreToolPluginManager;
  readonly recoverUnheldRuns: () => Promise<void>;
};

async function waitForTerminal(
  store: SqliteRequestDeliveryStore<unknown, CoreAcceptedRequestWork, unknown>,
  requestDeliveryIds: readonly string[],
): Promise<void> {
  const allTerminal = () =>
    requestDeliveryIds.every(
      (requestDeliveryId) => store.load(requestDeliveryId).unwrap().state === "terminal",
    );
  if (allTerminal()) return;
  const settled = Promise.withResolvers<void>();
  const terminalize = store.terminalize.bind(store);
  store.terminalize = (input) => {
    const result = terminalize(input);
    if (allTerminal()) settled.resolve();
    return result;
  };
  const timeout = setTimeout(() => {
    settled.reject(
      new Error(
        `Recovered requests did not become terminal: ${JSON.stringify(
          requestDeliveryIds.map((requestDeliveryId) => ({
            requestDeliveryId,
            state: store.load(requestDeliveryId).unwrap().state,
          })),
        )}`,
      ),
    );
  }, 4_000);
  try {
    await settled.promise;
  } finally {
    clearTimeout(timeout);
    store.terminalize = terminalize;
  }
  // Let the runner finish the turn that made the last request terminal.
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function reconstruct(input: {
  readonly dbPath: string;
  readonly blobStore: BlobStore;
  readonly onEffect?: () => void;
  readonly onModelCall?: () => void;
  readonly retryClock?: RetryClock;
  readonly transcriptStore?: TranscriptStore;
  readonly beforeActivate?: (
    bus: ReturnType<typeof createLilacBus>,
    store: RecoveredRun["store"],
  ) => Promise<void>;
  readonly createAgent?: (options: AiSdkPiAgentOptions<ToolSet>) => AiSdkPiAgent<ToolSet>;
  readonly nativeExecution?: NativeRunnerLifecycle;
  readonly reportFatalPanic?: (panic: Panic) => void;
  readonly durableWorkflowStore?: Parameters<typeof startBusAgentRunner>[0]["durableWorkflowStore"];
  readonly materializeClaudeCodeRun?: Parameters<
    typeof startBusAgentRunner
  >[0]["materializeClaudeCodeRun"];
}): Promise<RecoveredRun> {
  const config = scriptedModelConfig(
    input.createAgent || input.materializeClaudeCodeRun
      ? { agent: { retry: { enabled: false } } }
      : {},
  );
  if (input.materializeClaudeCodeRun) config.models.main = { model: "claude-code/sonnet" };
  const store = new SqliteRequestDeliveryStore({
    dbPath: input.dbPath,
    codecs: coreRequestDeliveryCodecs,
  });
  const journal = new SqliteAgentRunJournal({ dbPath: input.dbPath });
  const recovery = journal.loadRecoveryHeads().unwrap();
  const recoveryJoin = joinAgentRunRecoveryHeads({
    heads: recovery.heads,
    requestDeliveryStore: store,
    journal,
    logger: { warn: () => undefined },
  });
  const order: string[] = [];
  const raw = createInMemoryDeliveryBus();
  const publish = raw.publish.bind(raw);
  raw.publish = async (message, options) => {
    if (options.type === lilacEventTypes.EvtAgentOutputResponseText) {
      order.push(`surface:${options.headers?.request_id ?? "unknown"}`);
    }
    return publish(message, options);
  };
  const bus = createLilacBus(raw);
  const delivery = new RequestDeliveryCoordinator({
    store,
    blobStore: input.blobStore,
    admission: createCoreRequestDeliveryAdmission(input.blobStore),
  });
  const manager = pluginManager(testToolset(input.onEffect ?? (() => undefined)));
  const prompts = new Map<string, ModelMessage[][]>();
  const journalPort: Pick<
    AgentRunJournal,
    "openRun" | "writeCheckpoint" | "markTerminal" | "resetRun" | "removeReconciled"
  > = {
    openRun: journal.openRun.bind(journal),
    writeCheckpoint: journal.writeCheckpoint.bind(journal),
    resetRun: journal.resetRun.bind(journal),
    removeReconciled: journal.removeReconciled.bind(journal),
    markTerminal: (handle, terminal) => {
      order.push(`terminal:${handle.requestId}`);
      return journal.markTerminal(handle, terminal);
    },
  };
  const runner = await startBusAgentRunner({
    bus,
    blobStore: input.blobStore,
    requestDelivery: delivery,
    agentRunJournal: journalPort,
    transcriptStore: input.transcriptStore,
    retryClock: input.retryClock,
    ...(input.durableWorkflowStore ? { durableWorkflowStore: input.durableWorkflowStore } : {}),
    ...(input.nativeExecution ? { nativeExecution: input.nativeExecution } : {}),
    subscriptionId: `crash-recovery-${crypto.randomUUID()}`,
    config,
    ...(input.materializeClaudeCodeRun
      ? { materializeClaudeCodeRun: input.materializeClaudeCodeRun }
      : {}),
    pluginManager: manager,
    startPaused: true,
    issueControlCapability: () => ({
      capability: "crash-recovery",
      principal: null,
    }),
    reportFatalPanic: (panic) => {
      if (input.reportFatalPanic) return input.reportFatalPanic(panic);
      throw panic;
    },
    createAgent: (options: AiSdkPiAgentOptions<ToolSet>) => {
      if (input.createAgent) return input.createAgent(options);
      if (input.materializeClaudeCodeRun) return new AiSdkPiAgent(options);
      let call = 0;
      return new AiSdkPiAgent({
        ...options,
        model: new MockLanguageModelV4({
          modelId: "crash-recovery",
          doStream: async (modelCall) => {
            input.onModelCall?.();
            const promptKey = JSON.stringify(modelCall.prompt);
            const observed = prompts.get(promptKey) ?? [];
            observed.push(structuredClone(modelCall.prompt));
            prompts.set(promptKey, observed);
            if (promptKey.includes("repeat tool effect") && call === 0) {
              call += 1;
              return toolStep(`repeat-${crypto.randomUUID()}`);
            }
            call += 1;
            return textStep("recovered");
          },
        }),
      });
    },
  });
  const recovered = (
    await delivery.recoverAccepted(
      (record) => {
        const decision = selectAgentRunAcceptedRecovery(recoveryJoin, record.requestDeliveryId);
        return decision.kind === "retained-active"
          ? Promise.resolve(Result.ok(undefined))
          : runner.resumeAcceptedDelivery(
              record,
              decision.kind === "resume" ? decision.head : undefined,
            );
      },
      {
        terminalRecovery: (record) => {
          const decision = selectAgentRunAcceptedRecovery(recoveryJoin, record.requestDeliveryId);
          if (decision.kind !== "terminal") return undefined;
          return {
            outcome: decision.outcome,
            ...(decision.finalReplayDeadline === undefined
              ? {}
              : { finalReplayDeadline: decision.finalReplayDeadline }),
          };
        },
        prepareTerminalRecovery: (record) =>
          Promise.resolve(runner.discardPausedRecoveredDelivery(record.requestDeliveryId)),
      },
    )
  ).unwrap();
  expect(recovered.failures).toEqual([]);
  removeFullyReconciledAgentRunTerminalHeads({
    heads: recoveryJoin.heads,
    requestDeliveryStore: store,
    journal,
  });
  await input.beforeActivate?.(bus, store);
  runner.activate();
  const recoverUnheldRuns = createUnheldRunRecovery({
    journal,
    requestDelivery: { store, coordinator: delivery },
    runner,
    transcriptStore: { releaseAgentRunCheckpointBlobs: () => Result.ok(undefined) },
    logger: { warn: () => undefined, error: () => undefined },
  });
  return { prompts, order, runner, store, journal, bus, manager, recoverUnheldRuns };
}

async function publishSteer(
  run: RecoveredRun,
  owner: AcceptedRequestDelivery<CoreAcceptedRequestWork>,
  text: string,
): Promise<string> {
  const requestDeliveryId = crypto.randomUUID();
  const { headers } = owner.work;
  const data = {
    requestDeliveryId,
    queue: "steer" as const,
    messages: [{ role: "user" as const, content: text }],
    raw: { requiresActive: true },
  };
  run.store
    .prepare({
      requestDeliveryId,
      requestId: owner.requestId,
      envelope: { headers, data },
      inputHandles: [],
      createdAt: Date.now(),
    })
    .unwrap();
  await resultValue(run.bus.publish(lilacEventTypes.CmdRequestMessage, data, { headers }));
  return requestDeliveryId;
}

/** Records the states and the final texts that the user of a request gets. */
async function recordAnswers(
  bus: ReturnType<typeof createLilacBus>,
  requestId: string,
): Promise<string[]> {
  const told: string[] = [];
  const tail = { mode: "tail", offset: { type: "now" } } as const;
  await resultValue(
    bus.subscribeTopic(
      "evt.request",
      tail,
      async (message) => {
        if (message.type === lilacEventTypes.EvtRequestLifecycleChanged)
          told.push(message.data.state);
        return Result.ok(undefined);
      },
      () => "dead-letter",
    ),
  );
  await resultValue(
    bus.subscribeTopic(
      outReqTopic(requestId),
      tail,
      async (message) => {
        if (message.type === lilacEventTypes.EvtAgentOutputResponseText)
          told.push(message.data.finalText);
        return Result.ok(undefined);
      },
      () => "dead-letter",
    ),
  );
  return told;
}

async function closeRecovered(run: RecoveredRun): Promise<void> {
  await run.runner.stop();
  await run.manager.destroy();
  run.journal.close();
  run.store.close();
  await run.bus.close();
}

function messagesFor(run: RecoveredRun, marker: string): string {
  const match = [...run.prompts.entries()].find(([requestId]) => requestId.includes(marker));
  return JSON.stringify(match?.[1] ?? []);
}

class RecoveryMailbox<T> {
  private readonly values: T[] = [];
  private readonly readers: Array<(value: IteratorResult<T>) => void> = [];
  private closed = false;

  push(value: T): void {
    const reader = this.readers.shift();
    if (reader) reader({ done: false, value });
    else this.values.push(value);
  }

  close(): void {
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

type OpenAIResponsesSocketEvent = Parameters<typeof openAIResponseCodec.decode>[0];

class RecoverySocket implements OpenAIResponsesSocket {
  readonly events = new RecoveryMailbox<
    ResultType<OpenAIResponsesSocketEvent, AgentAdapterFailure>
  >();
  readonly outgoing = new RecoveryMailbox<Record<string, unknown>>();

  send(payload: Parameters<OpenAIResponsesSocket["send"]>[0]) {
    this.outgoing.push({ ...payload });
    return Result.ok(undefined);
  }

  close(): void {
    this.events.close();
  }

  emit(event: object): void {
    this.events.push(Result.ok(event as OpenAIResponsesSocketEvent));
  }

  created(id: string, previousResponseId?: string): void {
    this.emit({
      type: "response.created",
      response: {
        id,
        previous_response_id: previousResponseId,
        status: "in_progress",
        output: [],
      },
    });
  }
}

async function waitForRecoveryState(predicate: () => boolean): Promise<void> {
  for (let turn = 0; turn < 20_000; turn += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("Native recovery state did not settle");
}

describe("agent run hard-crash recovery", () => {
  it.each([true, false])(
    "restores MCP image checkpoints through model binding when the file survives: %s",
    async (survives) => {
      const first = await fixture();
      const accepted = acceptWork(first.store, { label: "MCP screenshot recovery" }, 1);
      const bytes = Buffer.from("screenshot-image-bytes");
      const localPath = join(first.directory, "screenshot.png");
      await writeFile(localPath, bytes);
      const registry = new McpImageCheckpointRegistry();
      registry.remember({
        toolCallId: "screenshot-call",
        outputIndex: 0,
        localPath,
        mediaType: "image/png",
        byteLength: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
      const messages: ModelMessage[] = [
        { role: "user", content: "MCP screenshot recovery" },
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: "screenshot-call", toolName: "builtin", input: {} },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "screenshot-call",
              toolName: "builtin",
              output: {
                type: "content",
                value: [
                  {
                    type: "file",
                    mediaType: "image/png",
                    data: { type: "data", data: bytes.toString("base64") },
                  },
                ],
              },
            },
          ],
        },
      ];
      (
        await persistBlobBackedAgentRunCheckpoint({
          journal: first.journal,
          handle: first.journal.openRun(accepted.work).unwrap(),
          messages,
          mcpImages: registry,
          blobStore: first.blobStore,
          identityProjection: createStoredMessageIdentityProjectionV1(),
          retainedRequestDeliveries: [],
        })
      ).unwrap();
      first.journal.close();
      first.store.close();
      if (!survives) await rm(localPath);
      let effects = 0;
      const run = await reconstruct({
        dbPath: first.dbPath,
        blobStore: first.blobStore,
        onEffect: () => {
          effects += 1;
        },
      });
      await waitForTerminal(run.store, [accepted.requestDeliveryId]);
      const prompt = messagesFor(run, "MCP screenshot recovery");
      if (survives) {
        expect(prompt).toContain(bytes.toString("base64"));
        expect(prompt).not.toContain("Image unavailable during recovery");
      } else {
        expect(prompt).toContain("Image unavailable during recovery");
        expect(prompt).toContain(localPath);
        expect(prompt).not.toContain(bytes.toString("base64"));
      }
      expect(effects).toBe(0);
      await closeRecovered(run);
      await resultValue(first.blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
    },
  );

  it.each([
    ["for a moment", 2],
    ["until the maintenance takes the request up again", Number.POSITIVE_INFINITY],
  ])("answers once when the storage refuses the transcript %s", async (_name, refusals) => {
    const initial = await fixture();
    const accepted = acceptWork(initial.store, { label: "transcript-save-failure" }, 1);
    initial.store.close();
    initial.journal.close();
    const transcripts = new TemporaryTranscriptStore();
    let isFull = true;
    let refused = 0;
    let modelCalls = 0;
    let waited = 0;
    const error = new TranscriptStoreSqliteDriverFailure({
      operation: "save-request-transcript",
      code: "SQLITE_FULL",
      message: "Transcript storage is full",
    });
    const save = spyOn(transcripts, "saveRequestTranscript").mockImplementation(() => {
      refused += 1;
      return refused <= refusals && isFull ? Result.err(error) : Result.ok(undefined);
    });
    const states: string[] = [];
    const finalTexts: string[] = [];
    const run = await reconstruct({
      dbPath: initial.dbPath,
      blobStore: initial.blobStore,
      transcriptStore: transcripts,
      retryClock: {
        now: () => waited,
        sleep: async (durationMs) => {
          waited += durationMs;
        },
      },
      onModelCall: () => {
        modelCalls += 1;
      },
      beforeActivate: async (bus) => {
        (
          await bus.subscribeTopic(
            "evt.request",
            { mode: "tail", offset: { type: "now" } },
            async (message) => {
              if (message.type === lilacEventTypes.EvtRequestLifecycleChanged)
                states.push(message.data.state);
              return Result.ok(undefined);
            },
            () => "dead-letter",
          )
        ).unwrap();
        (
          await bus.subscribeTopic(
            outReqTopic(accepted.requestId),
            { mode: "tail", offset: { type: "now" } },
            async (message) => {
              if (message.type === lilacEventTypes.EvtAgentOutputResponseText)
                finalTexts.push(message.data.finalText);
              return Result.ok(undefined);
            },
            () => "dead-letter",
          )
        ).unwrap();
      },
    });
    try {
      if (refusals === Number.POSITIVE_INFINITY) {
        await run.runner.waitForIdle();
        expect(run.store.load(accepted.requestDeliveryId).unwrap().state).toBe("accepted");
        expect(states).toEqual(["running"]);
        expect(finalTexts).toEqual([]);
        expect(waited).toBeGreaterThan(10_000);

        isFull = false;
        await run.recoverUnheldRuns();
        expect(run.store.load(accepted.requestDeliveryId).unwrap().state).toBe("accepted");
        await run.recoverUnheldRuns();
      }
      await waitForTerminal(run.store, [accepted.requestDeliveryId]);
      await run.runner.waitForIdle();
      expect(states.at(-1)).toBe("resolved");
      expect(states).not.toContain("failed");
      expect(finalTexts).toEqual(["recovered"]);
      expect(modelCalls).toBe(1);
      expect(run.store.load(accepted.requestDeliveryId).unwrap()).toMatchObject({
        state: "terminal",
        outcome: { kind: "completed" },
      });
    } finally {
      await closeRecovered(run);
      save.mockRestore();
      transcripts.close();
    }
  });

  it("keeps a failed request accepted when Core has to end before its user hears of the failure", async () => {
    const initial = await fixture();
    const accepted = acceptWork(initial.store, { label: "failure-ends-core" }, 1);
    initial.store.close();
    initial.journal.close();
    const transcripts = new TemporaryTranscriptStore();
    const panic = new Panic({ message: "transcript commit has an unknown outcome" });
    const save = spyOn(transcripts, "saveRequestTranscript").mockImplementation(() => {
      throw panic;
    });
    const reported = Promise.withResolvers<Panic>();
    const run = await reconstruct({
      dbPath: initial.dbPath,
      blobStore: initial.blobStore,
      transcriptStore: transcripts,
      reportFatalPanic: reported.resolve,
      createAgent: (options) =>
        new AiSdkPiAgent({
          ...options,
          model: new MockLanguageModelV4({
            doStream: async () => {
              throw new Error("the provider refuses");
            },
          }),
        }),
    });
    try {
      expect(await reported.promise).toBe(panic);
      expect(save).toHaveBeenCalledTimes(1);
      expect(run.order).toEqual([]);
      expect(run.store.load(accepted.requestDeliveryId).unwrap().state).toBe("accepted");
    } finally {
      await closeRecovered(run).catch((error: unknown) => expect(error).toBe(panic));
      save.mockRestore();
      transcripts.close();
    }
  });

  it("ends exhausted native steering once, and runs only the input that is absent from its checkpoint", async () => {
    const initial = await fixture();
    const owner = acceptWork(initial.store, { label: "native-recovery-owner" }, 1);
    initial.journal.close();
    initial.store.close();
    const socket = new RecoverySocket();
    let connectionCount = 0;
    const laterPrompts: string[] = [];
    const failed = await reconstruct({
      dbPath: initial.dbPath,
      blobStore: initial.blobStore,
      createAgent: (options) => {
        if (connectionCount > 0)
          return new AiSdkPiAgent({
            ...options,
            model: new MockLanguageModelV4({
              doStream: async ({ prompt }) => {
                laterPrompts.push(JSON.stringify(prompt));
                return textStep("answer to the correction");
              },
            }),
          });
        return new AiSdkPiAgent({
          ...options,
          adapterFactory: () =>
            new OpenAIResponsesAgentAdapter({
              model: "gpt-6-astra",
              transport: "websocket",
              connect: async () => {
                connectionCount += 1;
                return Result.ok(socket);
              },
            }),
        });
      },
    });
    const told = await recordAnswers(failed.bus, owner.requestId);
    expect((await socket.outgoing.next()).value).toMatchObject({ type: "response.create" });
    socket.created("native-parent");
    const committedId = await publishSteer(failed, owner, "native committed correction");
    expect((await socket.outgoing.next()).value).toMatchObject({ type: "response.steer" });
    socket.emit({
      type: "response.steer.accepted",
      steer: { id: "committed-steer", previous_response_id: "native-parent" },
    });
    socket.emit({
      type: "response.incomplete",
      response: {
        id: "native-parent",
        status: "incomplete",
        incomplete_details: { reason: "steered" },
        output: [],
      },
    });
    socket.created("native-successor", "native-parent");
    await waitForRecoveryState(() =>
      failed.journal
        .loadRecoveryHeads()
        .unwrap()
        .heads.some((head) =>
          head.checkpoint?.retainedRequestDeliveries.some(
            (delivery) => delivery.requestDeliveryId === committedId,
          ),
        ),
    );
    const pendingId = await publishSteer(failed, owner, "native pending correction");
    expect((await socket.outgoing.next()).value).toMatchObject({ type: "response.steer" });
    socket.emit({
      type: "response.steer.accepted",
      steer: { id: "pending-steer", previous_response_id: "native-successor" },
    });
    socket.events.push(
      Result.err(
        new AgentAdapterFailure({
          reason: "unavailable",
          message: "WebSocket closed after steering acceptance",
          replaySafety: "reconcile",
        }),
      ),
    );
    await waitForTerminal(failed.store, [owner.requestDeliveryId, committedId, pendingId]);
    await failed.runner.waitForIdle();
    expect(connectionCount).toBe(1);
    expect(
      [owner.requestDeliveryId, committedId, pendingId].map((id) => {
        const record = failed.store.load(id).unwrap();
        return record.state === "terminal" ? record.outcome.kind : record.state;
      }),
    ).toEqual(["failed", "completed", "completed"]);
    expect(told.filter((entry) => entry !== "running")).toEqual([
      "failed",
      "Error: WebSocket closed after steering acceptance",
      "resolved",
      "answer to the correction",
    ]);
    expect(laterPrompts).toHaveLength(1);
    expect(laterPrompts[0]!.match(/native pending correction/g)).toHaveLength(1);
    expect(laterPrompts[0]).not.toContain("native committed correction");
    expect(failed.journal.loadRecoveryHeads().unwrap().heads).toEqual([]);
    await closeRecovered(failed);
    await resultValue(initial.blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  it("ends a failed Claude run once, and answers the steer that it had not confirmed", async () => {
    const initial = await fixture();
    const owner = acceptWork(initial.store, { label: "claude-usage-limit" }, 1);
    initial.journal.close();
    initial.store.close();
    const transcripts = new TemporaryTranscriptStore();
    const prompts: string[] = [];
    const started = Promise.withResolvers<void>();
    const injected = Promise.withResolvers<void>();
    const limit = Promise.withResolvers<never>();
    let runs = 0;
    const run = await reconstruct({
      dbPath: initial.dbPath,
      blobStore: initial.blobStore,
      transcriptStore: transcripts,
      materializeClaudeCodeRun: async (options) => {
        const runIndex = runs++;
        const materialized = claudeRun({
          options,
          start: { mode: "fresh", sessionId: crypto.randomUUID() },
          runIndex,
          contextTokens: () => 100,
          doStream: async ({ prompt }) => {
            prompts.push(JSON.stringify(prompt));
            if (runIndex > 0) return level1TextStep("late answer");
            started.resolve();
            return limit.promise;
          },
        });
        return {
          ...materialized,
          control: {
            ...materialized.control,
            inject: () => {
              injected.resolve();
              return true;
            },
          },
        };
      },
    });
    const told = await recordAnswers(run.bus, owner.requestId);
    try {
      await started.promise;
      const steerId = await publishSteer(run, owner, "and in French");
      await injected.promise;
      limit.reject(new Error("usage limit reached"));
      await run.runner.waitForIdle();
      expect(run.store.load(owner.requestDeliveryId).unwrap()).toMatchObject({
        state: "terminal",
        outcome: { kind: "failed" },
      });
      expect(run.store.load(steerId).unwrap()).toMatchObject({
        state: "terminal",
        outcome: { kind: "completed" },
      });
      await run.recoverUnheldRuns();
      await run.recoverUnheldRuns();
      await run.runner.waitForIdle();
      expect(told.filter((entry) => entry !== "running")).toEqual([
        "failed",
        expect.stringMatching(/^Error: /u),
        "resolved",
        "late answer",
      ]);
      expect(prompts).toHaveLength(2);
      expect(prompts[1]!.match(/and in French/g)).toHaveLength(1);
    } finally {
      await closeRecovered(run);
      transcripts.close();
      await resultValue(initial.blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
    }
  });

  it.each(["the request", "the input that it had taken"] as const)(
    "a start finishes the end of an agent with attachments whose workflow was gone, when %s had not ended",
    async (unended) => {
      const first = await fixture();
      const workflow = { runId: "run", operationId: "agent", dispatchEpoch: "dispatch-epoch-1" };
      const owner = acceptWork(
        first.store,
        { label: "workflow-owner", requestId: "wfr:workflow-owner", raw: { workflow } },
        1,
      );
      const steer = acceptWork(
        first.store,
        {
          label: "workflow-steer",
          requestId: owner.requestId,
          sessionId: owner.work.sessionId,
          queue: "steer",
          raw: { requiresActive: true },
        },
        2,
      );
      checkpoint(
        first.journal,
        owner,
        [{ role: "user", content: "workflow-owner with workflow-steer" }],
        [{ requestDeliveryId: steer.requestDeliveryId, outcome: { kind: "completed" } }],
      );
      first.store
        .registerOutputHandle({
          requestDeliveryId: owner.requestDeliveryId,
          handle: { version: 1, objectId: "b1_11111111111111111111111111111111" },
          metadata: { mimeType: "text/plain" },
          createdAt: firstDeliveryAt + 3,
        })
        .unwrap();
      first.journal.close();
      first.store.close();

      const unendedId = (unended === "the request" ? owner : steer).requestDeliveryId;
      const refused = Promise.withResolvers<void>();
      const run = await reconstruct({
        dbPath: first.dbPath,
        blobStore: first.blobStore,
        // Without its receipt the run ends before its final text, which would have given the deadline.
        durableWorkflowStore: {
          takeWorkflowRequest: async () => ({ policy: { ...workflow, originSession: {} } }),
          claimWorkflowRequest: () => true,
          recordWorkflowRequestTerminal: () => false,
          expireWorkflowRequest: () => undefined,
        } as unknown as DurableWorkflowStore,
        beforeActivate: async (_bus, store) => {
          const terminalize = store.terminalize.bind(store);
          store.terminalize = (input) => {
            if (input.requestDeliveryId !== unendedId) return terminalize(input);
            refused.resolve();
            return Result.err(
              new RequestDeliverySqliteFailure({ code: "SQLITE_FULL", message: "disk is full" }),
            );
          };
        },
      });
      await refused.promise;
      await closeRecovered(run);

      const next = await reconstruct({ dbPath: first.dbPath, blobStore: first.blobStore });
      await next.runner.waitForIdle();
      expect(next.order).toEqual([]);
      for (const { requestDeliveryId } of [owner, steer])
        expect(next.store.load(requestDeliveryId).unwrap().state).toBe("terminal");
      expect(next.journal.loadRecoveryHeads().unwrap().heads).toEqual([]);
      await closeRecovered(next);
      await resultValue(first.blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
    },
  );

  it("a start ends what a request had taken when the journal does not know of its end", async () => {
    const first = await fixture();
    const owner = acceptWork(first.store, { label: "unmarked-owner" }, 1);
    const steer = acceptWork(
      first.store,
      {
        label: "unmarked-steer",
        requestId: owner.requestId,
        sessionId: owner.work.sessionId,
        queue: "steer",
        raw: { requiresActive: true },
      },
      2,
    );
    checkpoint(
      first.journal,
      owner,
      [{ role: "user", content: "unmarked-owner with unmarked-steer" }],
      [{ requestDeliveryId: steer.requestDeliveryId, outcome: { kind: "completed" } }],
    );
    // A stop follows the first write of the end, for example of a run that was cancelled in the queue.
    first.store
      .terminalize({
        requestDeliveryId: owner.requestDeliveryId,
        outcome: { kind: "cancelled", code: "cancelled-while-queued" },
        terminalAt: firstDeliveryAt + 3,
        transportCommitRequired: false,
      })
      .unwrap();
    first.journal.close();
    first.store.close();

    const run = await reconstruct({ dbPath: first.dbPath, blobStore: first.blobStore });
    await run.runner.waitForIdle();
    expect(run.prompts.size).toBe(0);
    expect(run.store.load(steer.requestDeliveryId).unwrap()).toMatchObject({
      state: "terminal",
      outcome: { kind: "completed" },
    });
    expect(run.journal.loadRecoveryHeads().unwrap().heads).toEqual([]);
    await closeRecovered(run);
    await resultValue(first.blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  it.each(["completed", "failed"] as const)(
    "persists the inherited compaction summary when a recovered native run ends %s",
    async (outcome) => {
      const initial = await fixture();
      const requestId = "native:thread-1:m3";
      const opening: StoredMessageV1 = {
        role: "user",
        content:
          '<LILAC_META:v1>{"platform":"native","thread_id":"thread-1","message_id":"m3"}</LILAC_META:v1>\nthird',
      };
      const summary: StoredMessageV1 = {
        role: "user",
        content: "<context-compaction>\nsummary of m1 and m2\n</context-compaction>",
      };
      const accepted = acceptWork(
        initial.store,
        {
          label: "native-compacted-recovery",
          requestId,
          requestClient: "native",
          messages: [
            { role: "user", content: "first" },
            { role: "assistant", content: "answer one" },
            opening,
          ],
        },
        1,
      );
      checkpoint(initial.journal, accepted, [summary, opening]);
      initial.journal.close();
      initial.store.close();
      const transcripts = new TemporaryTranscriptStore();
      const run = await reconstruct({
        dbPath: initial.dbPath,
        blobStore: initial.blobStore,
        transcriptStore: transcripts,
        nativeExecution: {
          validate: () => Result.ok({ safetyMode: "restricted" }),
          settled: async () => Result.ok(undefined),
        },
        ...(outcome === "failed"
          ? {
              createAgent: (options: AiSdkPiAgentOptions<ToolSet>) =>
                new AiSdkPiAgent({
                  ...options,
                  model: new MockLanguageModelV4({
                    modelId: "crash-recovery",
                    doStream: async () => {
                      throw new Error("recovered provider failure");
                    },
                  }),
                }),
            }
          : {}),
      });
      try {
        await waitForTerminal(run.store, [accepted.requestDeliveryId]);
        expect(run.store.load(accepted.requestDeliveryId).unwrap()).toMatchObject({
          outcome: { kind: outcome },
        });
        const saved = transcripts.getRequestTranscript({ requestId }).unwrap();
        expect(saved?.messages.slice(0, 2)).toEqual([summary, opening]);
      } finally {
        await closeRecovered(run);
        transcripts.close();
        await resultValue(initial.blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
      }
    },
  );

  it("reconstructs original, semantic, tool, subagent, and terminal boundaries", async () => {
    const first = await fixture();
    const records: AcceptedRequestDelivery<CoreAcceptedRequestWork>[] = [];
    const original = acceptWork(first.store, { label: "accepted-original" }, 1);
    records.push(original);
    const initial = acceptWork(first.store, { label: "initial-checkpoint" }, 2);
    records.push(initial);
    checkpoint(first.journal, initial, [{ role: "user", content: "initial checkpoint" }]);

    const streaming = acceptWork(
      first.store,
      {
        label: "unsafe-stream-partial",
        messages: [{ role: "user", content: "unsafe partial" }],
      },
      3,
    );
    records.push(streaming);
    checkpoint(first.journal, streaming, [
      { role: "user", content: "stream request" },
      { role: "assistant", content: "safe completed prefix" },
    ]);

    const beforeToolResult = acceptWork(first.store, { label: "repeat-tool-effect" }, 4);
    records.push(beforeToolResult);
    checkpoint(first.journal, beforeToolResult, [{ role: "user", content: "repeat tool effect" }]);

    const completedToolMessages = projectStoredMessagesV1([
      { role: "user", content: "completed tool checkpoint" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "completed-tool",
            toolName: "builtin",
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "completed-tool",
            toolName: "builtin",
            output: { type: "text", value: "durable effect result" },
          },
        ],
      },
    ]).unwrap();
    const afterToolResult = acceptWork(first.store, { label: "completed-tool-result" }, 5);
    records.push(afterToolResult);
    checkpoint(first.journal, afterToolResult, completedToolMessages);

    for (const [index, profile] of ["explore", "general"].entries()) {
      const subagent = acceptWork(
        first.store,
        {
          label: `subagent-${index}`,
          raw: { subagent: { profile, depth: 1 } },
        },
        6 + index,
      );
      records.push(subagent);
      checkpoint(first.journal, subagent, [{ role: "user", content: `subagent durable ${index}` }]);
    }

    const repeatedTail = acceptWork(first.store, { label: "repeat-terminal-tail" }, 8);
    records.push(repeatedTail);
    checkpoint(first.journal, repeatedTail, [
      {
        role: "user",
        content: "repeat terminal tail after prior surface initiation",
      },
    ]);

    const terminal = acceptWork(first.store, { label: "terminal-marker" }, 9);
    records.push(terminal);
    const terminalHandle = checkpoint(first.journal, terminal, [
      { role: "user", content: "must not rerun" },
    ]);
    first.journal
      .markTerminal(terminalHandle, {
        outcome: { kind: "completed" },
      })
      .unwrap();

    first.journal.close();
    first.store.close();

    let effects = 0;
    const run = await reconstruct({
      dbPath: first.dbPath,
      blobStore: first.blobStore,
      onEffect: () => {
        effects += 1;
      },
    });
    await waitForTerminal(
      run.store,
      records.map((record) => record.requestDeliveryId),
    );

    expect(messagesFor(run, "accepted-original")).toContain("accepted-original");
    expect(messagesFor(run, "initial checkpoint")).toContain("initial checkpoint");
    expect(messagesFor(run, "safe completed prefix")).toContain("safe completed prefix");
    expect(messagesFor(run, "safe completed prefix")).not.toContain("unsafe partial");
    expect(messagesFor(run, "completed tool checkpoint")).toContain("durable effect result");
    expect(effects).toBe(1);
    expect(messagesFor(run, "subagent durable 0")).toContain("subagent durable 0");
    expect(messagesFor(run, "subagent durable 1")).toContain("subagent durable 1");
    expect(messagesFor(run, "terminal-marker")).toBe("[]");
    expect(messagesFor(run, "repeat terminal tail")).toContain("repeat terminal tail");
    for (const record of records.filter((candidate) => candidate !== terminal)) {
      const surface = run.order.indexOf(`surface:${record.requestId}`);
      const terminalMark = run.order.indexOf(`terminal:${record.requestId}`);
      expect(surface).toBeGreaterThanOrEqual(0);
      expect(terminalMark).toBeGreaterThan(surface);
    }

    await closeRecovered(run);
    await resultValue(first.blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  it("reapplies an accepted control and reconciles one already retained by a checkpoint", async () => {
    const first = await fixture();
    const prePrompt = acceptWork(
      first.store,
      { label: "control-before-checkpoint", sessionId: "control-before" },
      1,
    );
    checkpoint(first.journal, prePrompt, [{ role: "user", content: "pre-control prompt" }]);
    const preControl = acceptWork(
      first.store,
      {
        label: "control-reapply",
        requestId: prePrompt.requestId,
        sessionId: "control-before",
        queue: "steer",
        messages: [{ role: "user", content: "steering reapplied after crash" }],
        raw: { requiresActive: true },
      },
      2,
    );

    const postPrompt = acceptWork(
      first.store,
      { label: "control-after-checkpoint", sessionId: "control-after" },
      3,
    );
    const postControl = acceptWork(
      first.store,
      {
        label: "control-retained",
        requestId: postPrompt.requestId,
        sessionId: "control-after",
        queue: "steer",
        messages: [{ role: "user", content: "steering already durable" }],
        raw: { requiresActive: true },
      },
      4,
    );
    checkpoint(
      first.journal,
      postPrompt,
      [
        { role: "user", content: "post-control prompt" },
        { role: "user", content: "steering already durable" },
      ],
      [
        {
          requestDeliveryId: postControl.requestDeliveryId,
          outcome: { kind: "completed" },
        },
      ],
    );
    first.journal.close();
    first.store.close();

    const run = await reconstruct({
      dbPath: first.dbPath,
      blobStore: first.blobStore,
    });
    await waitForTerminal(run.store, [
      prePrompt.requestDeliveryId,
      preControl.requestDeliveryId,
      postPrompt.requestDeliveryId,
      postControl.requestDeliveryId,
    ]);
    expect(messagesFor(run, "post-control prompt")).toContain("steering already durable");
    expect(run.store.load(postControl.requestDeliveryId).unwrap().state).toBe("terminal");
    expect(messagesFor(run, "pre-control prompt")).toContain("steering reapplied after crash");
    expect(run.store.load(preControl.requestDeliveryId).unwrap().state).toBe("terminal");

    await closeRecovered(run);
    await resultValue(first.blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  it("converges terminal owners after crashes before and during retained control terminalization", async () => {
    const first = await fixture();
    const requestDeliveryIds: string[] = [];
    const ownerLabels: string[] = [];

    for (const [index, terminalizedControlCount] of [0, 1].entries()) {
      const ownerLabel = `partial-terminal-owner-${index}`;
      const owner = acceptWork(first.store, { label: ownerLabel }, 1 + index * 3);
      ownerLabels.push(ownerLabel);
      const controls = [0, 1].map((controlIndex) =>
        acceptWork(
          first.store,
          {
            label: `partial-terminal-control-${index}-${controlIndex}`,
            requestId: owner.requestId,
            sessionId: owner.work.sessionId,
            queue: "steer",
            raw: { requiresActive: true },
          },
          2 + index * 3 + controlIndex,
        ),
      );
      const retainedRequestDeliveries = controls.map((control) => ({
        requestDeliveryId: control.requestDeliveryId,
        outcome: {
          kind: "completed" as const,
          code: "retained-control-applied",
        },
      }));
      const handle = checkpoint(
        first.journal,
        owner,
        [{ role: "user", content: `terminal checkpoint ${index}` }],
        retainedRequestDeliveries,
      );
      first.journal
        .markTerminal(handle, {
          outcome: { kind: "completed", code: "owner-completed" },
          finalReplayDeadline: firstDeliveryAt + 99,
        })
        .unwrap();
      first.store
        .terminalize({
          requestDeliveryId: owner.requestDeliveryId,
          outcome: { kind: "completed", code: "owner-completed" },
          terminalAt: firstDeliveryAt + 20,
          transportCommitRequired: false,
          finalReplayDeadline: firstDeliveryAt + 99,
        })
        .unwrap();
      for (const control of controls.slice(0, terminalizedControlCount)) {
        first.store
          .terminalize({
            requestDeliveryId: control.requestDeliveryId,
            outcome: { kind: "completed", code: "retained-control-applied" },
            terminalAt: firstDeliveryAt + 21,
            transportCommitRequired: false,
          })
          .unwrap();
      }
      requestDeliveryIds.push(
        owner.requestDeliveryId,
        ...controls.map((control) => control.requestDeliveryId),
      );
    }

    first.journal.close();
    first.store.close();

    const run = await reconstruct({
      dbPath: first.dbPath,
      blobStore: first.blobStore,
    });
    await waitForTerminal(run.store, requestDeliveryIds);
    for (const label of ownerLabels) expect(messagesFor(run, label)).toBe("[]");
    expect(run.journal.loadRecoveryHeads().unwrap().heads).toEqual([]);

    await closeRecovered(run);
    await resultValue(first.blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  it("resets one corrupt head and resumes its accepted original work", async () => {
    const first = await fixture();
    const corrupt = acceptWork(first.store, { label: "corrupt-original" }, 1);
    const valid = acceptWork(first.store, { label: "valid-checkpoint" }, 2);
    checkpoint(first.journal, corrupt, [{ role: "user", content: "corrupt checkpoint" }]);
    checkpoint(first.journal, valid, [{ role: "user", content: "valid durable checkpoint" }]);
    first.journal.close();
    first.store.close();
    const database = new Database(first.dbPath, { strict: true });
    database.run(
      "UPDATE agent_run_wal_heads SET checkpoint_json = '{' WHERE request_delivery_id = ?",
      [corrupt.requestDeliveryId],
    );
    database.close();

    const run = await reconstruct({
      dbPath: first.dbPath,
      blobStore: first.blobStore,
    });
    await waitForTerminal(run.store, [corrupt.requestDeliveryId, valid.requestDeliveryId]);
    expect(messagesFor(run, "corrupt-original")).toContain("corrupt-original");
    expect(messagesFor(run, "corrupt-original")).not.toContain("corrupt checkpoint");
    expect(messagesFor(run, "valid durable checkpoint")).toContain("valid durable checkpoint");

    await closeRecovered(run);
    await resultValue(first.blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });

  it("resets a future journal contract and resumes every accepted original", async () => {
    const first = await fixture();
    const records = [
      acceptWork(first.store, { label: "future-original-a" }, 1),
      acceptWork(first.store, { label: "future-original-b" }, 2),
    ];
    for (const record of records) {
      checkpoint(first.journal, record, [
        { role: "user", content: `discarded ${record.requestId}` },
      ]);
    }
    first.journal.close();
    first.store.close();
    const database = new Database(first.dbPath, { strict: true });
    database.run("UPDATE agent_run_wal_metadata SET schema_version = 99 WHERE singleton = 1");
    database.close();

    const run = await reconstruct({
      dbPath: first.dbPath,
      blobStore: first.blobStore,
    });
    await waitForTerminal(
      run.store,
      records.map((record) => record.requestDeliveryId),
    );
    expect(messagesFor(run, "future-original-a")).toContain("future-original-a");
    expect(messagesFor(run, "future-original-b")).toContain("future-original-b");
    expect(messagesFor(run, "future-original-a")).not.toContain(
      "discarded github:crash:future-original-a",
    );
    expect(messagesFor(run, "future-original-b")).not.toContain(
      "discarded github:crash:future-original-b",
    );

    await closeRecovered(run);
    await resultValue(first.blobStore.close({ deadlineAtMs: Date.now() + 1_000 }));
  });
});
