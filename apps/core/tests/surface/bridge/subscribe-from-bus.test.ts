import { describe, expect, it, spyOn } from "bun:test";
import { Panic, Result } from "better-result";

import { TemporaryTranscriptStore } from "../../../../../packages/transcript/tests/helpers/migrated-transcript-db";
import {
  adaptSurfaceOperationToRelay,
  bridgeBusToAdapter as bridgeBusToAdapterImpl,
  BusToAdapterEffectFailed,
  logIngressAcknowledgementCleanupFailure,
  mergeContinuationText,
} from "../../../src/surface/bridge/subscribe-from-bus";
import {
  SurfaceInvalidInput,
  SurfaceMessageNotFound,
  SurfaceOperationPartiallyCompleted,
  SurfaceOperationUnsupported,
  SurfacePermissionDenied,
  SurfacePlatformMismatch,
  SurfaceRateLimited,
  SurfaceSessionMismatch,
  SurfaceUnavailable,
  type SurfaceOperationError,
} from "@stanley2058/lilac-surface-contracts/adapter";
import type {
  SurfaceFinalTextMode,
  SurfaceOperationResult,
  SurfaceOutputPart,
  SurfaceOutputPartDisposition,
  SurfaceOutputResult,
  StartOutputOpts,
} from "@stanley2058/lilac-surface-contracts/adapter";
import type {
  ContentOpts,
  LimitOpts,
  SendOpts,
  SurfaceMessage,
  SurfaceSelf,
  SurfaceSession,
} from "@stanley2058/lilac-surface-contracts/types";
import type { MsgRef, SessionRef } from "@stanley2058/lilac-surface-contracts/types";
import { createDiscordRelayPolicy } from "@stanley2058/lilac-surface-discord/discord-runtime-descriptor";
import { createGithubRelayPolicy } from "@stanley2058/lilac-surface-github/github-runtime-descriptor";
import { SurfaceIngressAcknowledgementCleanupFailed } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";

import {
  createMemoryBlobStore,
  type BlobHandleV1,
  type BlobStore,
} from "@stanley2058/lilac-blob-storage";
import {
  createLilacBus,
  lilacEventTypes,
  outReqTopic,
  type LilacDataForType,
  type LilacEventType,
} from "@stanley2058/lilac-event-bus";
import {
  clearGithubAck,
  getGithubAck,
  setGithubAck,
  setGithubLatestRequestForSession,
  type GithubAckState,
} from "../../../../../packages/surface-github/src/github-state";
import {
  TranscriptStoreSqliteDriverFailure,
  type TranscriptStore,
} from "@stanley2058/lilac-transcript/transcript-store";
import { SurfaceAdapterTestBase } from "../../../../../packages/surface-contracts/tests/helpers/surface-adapter-test-base";
import {
  createInMemoryDeliveryBus as createInMemoryRawBus,
  type DeliveryObservation,
} from "../../../../../packages/event-bus/tests/helpers/in-memory-delivery-bus";

class FakeOutputStream {
  public readonly parts: SurfaceOutputPart[] = [];
  public readonly hydratedParts: SurfaceOutputPart[] = [];
  public finished = false;
  public aborted: string | undefined;
  public nextPushFailure: Error | null = null;
  public nextAbortFailure: Error | null = null;
  public finishFailure: string | null = null;
  /** Holds `finish` back, as a stream does while it waits for another attempt. */
  public waitToFinish: (() => Promise<void>) | null = null;
  public onAbort: (() => void) | null = null;
  public finishResult: SurfaceOutputResult | null = null;
  private created = false;

  constructor(
    private readonly onFirstPush?: () => void,
    private readonly finalTextMode: SurfaceFinalTextMode = "continuation",
    private readonly platform: "discord" | "github" | "native" = "discord",
    private readonly terminalPartTypes: ReadonlySet<SurfaceOutputPart["type"]> = new Set(),
  ) {}

  hydrateRecovery(parts: readonly SurfaceOutputPart[]): SurfaceOutputPartDisposition {
    this.hydratedParts.push(...parts);
    if (parts.some((part) => part.type === "text.delta" || part.type === "text.set")) {
      return "visible";
    }
    if (
      this.platform === "github" &&
      parts.some((part) => part.type === "tool.status" || part.type === "attachment.add")
    ) {
      return "terminal";
    }
    return this.platform === "discord" && parts.length > 0 ? "visible" : "ignored";
  }

  async push(
    part: SurfaceOutputPart,
  ): Promise<SurfaceOperationResult<SurfaceOutputPartDisposition>> {
    if (this.nextPushFailure) {
      const failure = this.nextPushFailure;
      this.nextPushFailure = null;
      return Result.err(
        new SurfaceUnavailable({
          platform: this.platform,
          operation: "push-output",
          message: failure.message,
        }),
      );
    }
    if (!this.created) {
      this.created = true;
      this.onFirstPush?.();
    }
    this.parts.push(part);
    if (this.terminalPartTypes.has(part.type)) return Result.ok("terminal");
    if (this.platform === "github" && part.type !== "text.delta" && part.type !== "text.set") {
      if (part.type === "tool.status" || part.type === "attachment.add") {
        return Result.ok("terminal");
      }
      return Result.ok("ignored");
    }
    return Result.ok("visible");
  }

  async finish(): Promise<SurfaceOperationResult<SurfaceOutputResult>> {
    await this.waitToFinish?.();
    if (this.finishFailure !== null) {
      return Result.err(
        new SurfaceUnavailable({
          platform: this.platform,
          operation: "finish-output",
          message: this.finishFailure,
        }),
      );
    }
    this.finished = true;
    if (this.finishResult) return Result.ok(this.finishResult);
    const last: MsgRef = { platform: "discord", channelId: "chan", messageId: "m_out" };
    return Result.ok({ created: [last], last });
  }

  async abort(reason?: string): Promise<SurfaceOperationResult<void>> {
    if (this.nextAbortFailure) {
      const failure = this.nextAbortFailure;
      this.nextAbortFailure = null;
      if (Panic.is(failure)) throw failure;
      return Result.err(
        new SurfaceUnavailable({
          platform: this.platform,
          operation: "abort-output",
          message: failure.message,
        }),
      );
    }
    this.aborted = reason;
    this.onAbort?.();
    return Result.ok(undefined);
  }

  getFinalTextMode(): SurfaceFinalTextMode {
    return this.finalTextMode;
  }
}

class FakeAdapter extends SurfaceAdapterTestBase {
  public lastStart: { sessionRef: SessionRef; opts?: StartOutputOpts } | null = null;
  public stream: FakeOutputStream | null = null;
  public starts: Array<{ sessionRef: SessionRef; opts?: StartOutputOpts }> = [];
  public streams: FakeOutputStream[] = [];
  public typingStarts: SessionRef[] = [];
  public typingStops = 0;
  public deletedMsgs: MsgRef[] = [];
  public sentTexts: Array<string | undefined> = [];
  public outputFinalTextMode: SurfaceFinalTextMode = "continuation";
  public outputFinalTextModesByStart: SurfaceFinalTextMode[] = [];
  public terminalPartTypes = new Set<SurfaceOutputPart["type"]>();
  public failNextStart = false;
  public nextStreamPushFailure: Error | null = null;
  private nextOutputMessageId = 1;

  async connect(): Promise<void> {
    throw new Error("not implemented");
  }
  async disconnect(): Promise<void> {
    throw new Error("not implemented");
  }
  async getSelf(): Promise<SurfaceSelf> {
    throw new Error("not implemented");
  }
  async listSessions(): Promise<SurfaceOperationResult<SurfaceSession[]>> {
    throw new Error("not implemented");
  }

  async startOutput(sessionRef: SessionRef, opts?: StartOutputOpts) {
    if (this.failNextStart) {
      this.failNextStart = false;
      return Result.err(
        new SurfaceUnavailable({
          platform: sessionRef.platform,
          operation: "start-output",
          message: "forced output start failure",
        }),
      );
    }
    this.lastStart = { sessionRef, opts };
    this.starts.push({ sessionRef, opts });
    const outputMessageId = `m_out_${this.nextOutputMessageId++}`;
    const mode = this.outputFinalTextModesByStart.shift() ?? this.outputFinalTextMode;
    const s = new FakeOutputStream(
      () => {
        if (sessionRef.platform !== "discord") return;
        opts?.onMessageCreated?.({
          platform: "discord",
          channelId: sessionRef.channelId,
          messageId: outputMessageId,
        });
      },
      mode,
      sessionRef.platform,
      this.terminalPartTypes,
    );
    this.stream = s;
    this.streams.push(s);
    s.nextPushFailure = this.nextStreamPushFailure;
    this.nextStreamPushFailure = null;
    return Result.ok(s);
  }

  override async startTyping(sessionRef: SessionRef) {
    this.typingStarts.push(sessionRef);
    return Result.ok({
      stop: async () => {
        this.typingStops += 1;
        return Result.ok(undefined);
      },
    });
  }

  async sendMsg(
    sessionRef: SessionRef,
    content: ContentOpts,
    _opts?: SendOpts,
  ): Promise<SurfaceOperationResult<MsgRef>> {
    this.sentTexts.push(content.text);
    return Result.ok({
      platform: sessionRef.platform,
      channelId: sessionRef.channelId,
      messageId: `m_sent_${this.sentTexts.length}`,
    } as MsgRef);
  }
  async readMsg(_msgRef: MsgRef): Promise<SurfaceOperationResult<SurfaceMessage | null>> {
    throw new Error("not implemented");
  }
  async listMsg(
    _sessionRef: SessionRef,
    _opts?: LimitOpts,
  ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
    throw new Error("not implemented");
  }
  async editMsg(_msgRef: MsgRef, _content: ContentOpts): Promise<SurfaceOperationResult<void>> {
    throw new Error("not implemented");
  }
  async deleteMsg(msgRef: MsgRef): Promise<SurfaceOperationResult<void>> {
    this.deletedMsgs.push(msgRef);
    return Result.ok(undefined);
  }
  async getReplyContext(
    _msgRef: MsgRef,
    _opts?: LimitOpts,
  ): Promise<SurfaceOperationResult<SurfaceMessage[]>> {
    throw new Error("not implemented");
  }

  async addReaction(_msgRef: MsgRef, _reaction: string): Promise<SurfaceOperationResult<void>> {
    throw new Error("not implemented");
  }
  async removeReaction(_msgRef: MsgRef, _reaction: string): Promise<SurfaceOperationResult<void>> {
    throw new Error("not implemented");
  }
  async listReactions(_msgRef: MsgRef): Promise<SurfaceOperationResult<string[]>> {
    throw new Error("not implemented");
  }

  async subscribe(): Promise<{ stop(): Promise<void> }> {
    throw new Error("not implemented");
  }

  async markRead(
    _sessionRef: SessionRef,
    _upToMsgRef?: MsgRef,
  ): Promise<SurfaceOperationResult<void>> {
    throw new Error("not implemented");
  }
}

async function bridgeBusToAdapter(
  input: Omit<
    Parameters<typeof bridgeBusToAdapterImpl>[0],
    "policy" | "blobStore" | "reportFatalError"
  > & {
    readonly blobStore?: BlobStore;
  },
) {
  const blobStore = input.blobStore ?? (await defaultBlobStore());
  const params = {
    ...input,
    reportFatalError: (error: Error) => {
      throw error;
    },
  };
  if (params.platform === "discord") {
    return bridgeBusToAdapterImpl({
      ...params,
      blobStore,
      platform: "discord",
      policy: createDiscordRelayPolicy(params.adapter),
    });
  }
  return bridgeBusToAdapterImpl({
    ...params,
    blobStore,
    platform: "github",
    policy: createGithubRelayPolicy(),
  });
}

let sharedBlobStore: BlobStore | undefined;

async function defaultBlobStore(): Promise<BlobStore> {
  if (sharedBlobStore) return sharedBlobStore;
  const created = await createMemoryBlobStore();
  sharedBlobStore = created.match({
    ok: (store) => store,
    err: (error) => {
      throw error;
    },
  });
  return sharedBlobStore;
}

async function startRelay(
  requestId: string,
  {
    adapter = new FakeAdapter(),
    onDelivery,
    failStartForTopic,
    platform = "discord",
    sessionId = "chan",
    ...options
  }: Partial<Omit<Parameters<typeof bridgeBusToAdapter>[0], "adapter" | "bus">> & {
    adapter?: FakeAdapter;
    onDelivery?: (delivery: DeliveryObservation) => void;
    failStartForTopic?: (topic: string) => boolean;
    sessionId?: string;
  } = {},
) {
  const raw = createInMemoryRawBus(onDelivery, undefined, undefined, failStartForTopic);
  const requestEventDeliveries: Array<() => Promise<unknown>> = [];
  const bus = createLilacBus({
    ...raw,
    subscribe: (topic, opts, handler) =>
      raw.subscribe(topic, opts, (message, context) => {
        const deliver = () => handler(message, context);
        if (topic === "evt.request") requestEventDeliveries.push(deliver);
        return deliver();
      }),
  });
  const bridge = await bridgeBusToAdapter({
    adapter,
    bus,
    platform,
    subscriptionId: "relay-test",
    idleTimeoutMs: 10_000,
    ...options,
  });
  const headers = { request_id: requestId, session_id: sessionId, request_client: platform };
  const publishOutput = <TType extends LilacEventType>(
    type: TType,
    data: LilacDataForType<TType>,
  ) => bus.publish(type, data, { headers: { request_id: requestId } });
  return {
    bus,
    adapter,
    bridge,
    publishOutput,
    publishReply: () => bus.publish(lilacEventTypes.EvtRequestReply, {}, { headers }),
    /** Delivers a recorded evt.request event again, as after a lost acknowledgement. */
    redeliverRequestEvent: (index: number) => requestEventDeliveries[index]!(),
    publishReanchor: () =>
      bus.publish(lilacEventTypes.CmdSurfaceOutputReanchor, { inheritReplyTo: true }, { headers }),
    publishDelta: (delta: string) =>
      publishOutput(lilacEventTypes.EvtAgentOutputDeltaText, { delta }),
    publishFinal: (finalText: string) =>
      publishOutput(lilacEventTypes.EvtAgentOutputResponseText, { finalText }),
  };
}

function finishedAnswers(adapter: FakeAdapter): Array<string | undefined> {
  return adapter.streams
    .filter((stream) => stream.finished)
    .map((stream) => stream.parts.findLast((part) => part.type === "text.set")?.text);
}

function discordHeaders(requestId: string, sessionId = "chan") {
  return { request_id: requestId, session_id: sessionId, request_client: "discord" as const };
}

function interruptRequest(raw: LilacDataForType<"cmd.request.message">["raw"]) {
  return {
    requestDeliveryId: crypto.randomUUID(),
    queue: "interrupt" as const,
    messages: [],
    raw,
  };
}

function recordingTranscriptStore(overrides: Partial<TranscriptStore> = {}) {
  const linked: MsgRef[] = [];
  const transcriptStore: TranscriptStore = {
    saveRequestTranscript: () => Result.ok(undefined),
    linkSurfaceMessagesToRequest: (input) => {
      linked.push(...input.created);
    },
    getTranscriptBySurfaceMessage: () => Result.ok(null),
    listSurfaceMessagesForRequest: () => [],
    close: () => {},
    ...overrides,
  };
  return { linked, transcriptStore };
}

async function uploadTestBlob(bytes: Uint8Array): Promise<BlobHandleV1> {
  const started = await (
    await defaultBlobStore()
  ).startUpload({
    source: bytes,
    retention: { kind: "durable" },
  });
  const upload = started.match({
    ok: (value) => value,
    err: (error) => {
      throw error;
    },
  });
  (await upload.completion).match({
    ok: () => undefined,
    err: (error) => {
      throw error;
    },
  });
  return upload.handle;
}

function relayFailure(error: SurfaceOperationError): BusToAdapterEffectFailed {
  try {
    adaptSurfaceOperationToRelay("push-output", Result.err(error));
    throw new Error("expected relay adaptation failure");
  } catch (cause) {
    expect(cause).toBeInstanceOf(BusToAdapterEffectFailed);
    if (!(cause instanceof BusToAdapterEffectFailed)) throw cause;
    return cause;
  }
}

describe("mergeContinuationText", () => {
  it("drops only the longest replayed overlap", () => {
    expect(mergeContinuationText("hello wor", "world")).toBe("hello world");
    expect(mergeContinuationText("abab", "ababc")).toBe("ababc");
    expect(mergeContinuationText("aaab", "abaa")).toBe("aaabaa");
    expect(mergeContinuationText("first", "second")).toBe("firstsecond");
    expect(mergeContinuationText("", "next")).toBe("next");
    expect(mergeContinuationText("kept", "")).toBe("kept");
  });

  it("merges long repeated continuations at the longest overlap", () => {
    const replayed = "a".repeat(200_000);
    expect(mergeContinuationText(`${replayed}b`, replayed)).toBe(`${replayed}b${replayed}`);
    expect(mergeContinuationText(replayed, `${replayed.slice(1)}c`)).toBe(`${replayed}c`);
  });
});

describe("surface operation relay adaptation", () => {
  it.each([
    new SurfaceOperationUnsupported({
      platform: "discord",
      operation: "push-output",
      message: "unsupported secret=hidden",
    }),
    new SurfacePlatformMismatch({
      operation: "push-output",
      refRole: "sessionRef",
      expectedPlatform: "discord",
      receivedPlatform: "github",
      message: "platform mismatch secret=hidden",
    }),
    new SurfaceSessionMismatch({
      operation: "push-output",
      refRole: "replyTo",
      expectedSessionId: "expected",
      receivedSessionId: "received",
      message: "session mismatch secret=hidden",
    }),
    new SurfaceInvalidInput({
      platform: "discord",
      operation: "push-output",
      field: "content",
      message: "invalid secret=hidden",
    }),
    new SurfaceMessageNotFound({
      platform: "discord",
      operation: "push-output",
      message: "missing secret=hidden",
    }),
    new SurfacePermissionDenied({
      platform: "discord",
      operation: "push-output",
      message: "forbidden secret=hidden",
    }),
  ])("classifies $error._tag as a safe permanent failure", (error) => {
    const failure = relayFailure(error);

    expect(failure).toMatchObject({
      operation: "push-output",
      failureKind: "permanent",
      surfaceErrorTag: error._tag,
      created: null,
      cause: { errorTag: error._tag },
    });
    expect(JSON.stringify(failure)).not.toContain("secret=hidden");
  });

  it.each([
    new SurfaceRateLimited({
      platform: "discord",
      operation: "push-output",
      retryAfterMs: 2500,
      message: "rate limited secret=hidden",
    }),
    new SurfaceUnavailable({
      platform: "discord",
      operation: "push-output",
      message: "unavailable secret=hidden",
    }),
  ])("classifies $error._tag as a safe transient failure", (error) => {
    const failure = relayFailure(error);

    expect(failure).toMatchObject({
      operation: "push-output",
      failureKind: "transient",
      surfaceErrorTag: error._tag,
      created: null,
      cause: { errorTag: error._tag },
    });
    expect(JSON.stringify(failure)).not.toContain("secret=hidden");
  });

  it("preserves partial-completion context without exposing the provider message", () => {
    const created = { platform: "discord" as const, channelId: "channel", messageId: "message" };
    const failure = relayFailure(
      new SurfaceOperationPartiallyCompleted({
        platform: "discord",
        operation: "push-output",
        created,
        message: "partial secret=hidden",
      }),
    );

    expect(failure).toMatchObject({
      operation: "push-output",
      failureKind: "partial-completion",
      surfaceErrorTag: "SurfaceOperationPartiallyCompleted",
      created,
      cause: { errorTag: "SurfaceOperationPartiallyCompleted" },
    });
    expect(JSON.stringify(failure)).not.toContain("secret=hidden");
  });
});

describe("bridgeBusToAdapter", () => {
  it("keeps an idle relay alive with invisible agent activity", async () => {
    const requestId = "discord:chan:msg_activity";
    const scheduled: Array<{ active: boolean; callback: () => void }> = [];

    const { adapter, bridge, publishReply, publishOutput } = await startRelay(requestId, {
      idleTimeoutMs: 60,
      scheduleIdleTimeout: (callback) => {
        const timeout = { active: true, callback };
        scheduled.push(timeout);
        return () => {
          timeout.active = false;
        };
      },
    });

    await publishReply();
    await publishOutput(lilacEventTypes.EvtAgentOutputActivity, { source: "model" });
    const originalTimeout = scheduled.shift();
    if (!originalTimeout) throw new Error("relay did not schedule its initial idle timeout");
    if (originalTimeout.active) originalTimeout.callback();

    expect(adapter.stream?.aborted).toBeUndefined();
    expect(adapter.stream?.parts).toEqual([]);

    const refreshedTimeout = scheduled.shift();
    if (!refreshedTimeout) throw new Error("activity did not refresh the relay idle timeout");
    if (refreshedTimeout.active) refreshedTimeout.callback();
    expect(adapter.stream?.aborted).toBe("timeout");

    await bridge.stop();
  });

  it("reuses the latest durable output ref and links a created message before terminal output", async () => {
    const requestId = "discord:chan:msg_recovery_stream";
    const recoveredRef: MsgRef = {
      platform: "discord",
      channelId: "chan",
      messageId: "m_before_crash",
    };
    const { linked, transcriptStore } = recordingTranscriptStore({
      listSurfaceMessagesForRequest: () => [recoveredRef],
    });
    const { adapter, bridge, publishReply, publishDelta, publishFinal } = await startRelay(
      requestId,
      {
        transcriptStore,
      },
    );

    await publishReply();

    expect(adapter.lastStart?.opts?.resumeAt).toEqual(recoveredRef);

    await publishDelta("continued");

    expect(linked).toEqual([{ platform: "discord", channelId: "chan", messageId: "m_out_1" }]);

    await publishFinal("continued");
    await bridge.stop();
  });

  it("unlinks a transient output ref that finish replaces with a final message", async () => {
    const requestId = "discord:chan:msg_preview_recovery";
    const unlinked: Array<{ platform: string; channelId: string; messageId: string }> = [];
    const { linked, transcriptStore } = recordingTranscriptStore({
      unlinkSurfaceMessage: (input) => {
        unlinked.push(input);
        return Result.ok({ requestId, checkpointDeleted: false });
      },
    });
    const { adapter, bridge, publishReply, publishDelta, publishFinal } = await startRelay(
      requestId,
      {
        transcriptStore,
      },
    );
    await publishReply();
    await publishDelta("preview");
    const finalRef: MsgRef = {
      platform: "discord",
      channelId: "chan",
      messageId: "m_final",
    };
    if (!adapter.stream) throw new Error("relay did not start an output stream");
    adapter.stream.finishResult = { created: [finalRef], last: finalRef };

    await publishFinal("final");

    expect(unlinked).toEqual([{ platform: "discord", channelId: "chan", messageId: "m_out_1" }]);
    expect(linked).toEqual([
      { platform: "discord", channelId: "chan", messageId: "m_out_1" },
      finalRef,
    ]);
    await bridge.stop();
  });

  it.each([
    ["discord:chan", "malformed"],
    ["github:octo/repo#1:10", "cross-platform"],
    ["discord:other:message", "cross-session"],
  ] as const)(
    "dead-letters an invalid initial %s target instead of starting top-level",
    async (requestId) => {
      const deliveries: DeliveryObservation[] = [];
      const { adapter, bridge, publishReply } = await startRelay(requestId, {
        onDelivery: (delivery) => deliveries.push(delivery),
        subscriptionId: `invalid-initial-${crypto.randomUUID()}`,
      });

      await publishReply();

      expect(adapter.streams).toHaveLength(0);
      expect(deliveries.at(-1)?.disposition).toBe("dead-letter");
      await bridge.stop();
    },
  );

  it("pushes normalized optional presentation parts to the GitHub output stream", async () => {
    const sessionId = `octo/optional-${crypto.randomUUID()}#1`;
    const requestId = `github:${sessionId}:10`;
    const { adapter, bridge, publishReply, publishOutput } = await startRelay(requestId, {
      platform: "github",
      sessionId,
      subscriptionId: `github-optional-${crypto.randomUUID()}`,
    });

    await publishReply();
    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaReasoning, {
      delta: "thinking",
      seq: 1,
    });
    await publishOutput(lilacEventTypes.EvtAgentOutputToolCall, {
      toolCallId: "tool",
      status: "start",
      display: "bash pwd",
    });
    await publishOutput(lilacEventTypes.EvtAgentOutputResponseBinary, {
      blob: await uploadTestBlob(new TextEncoder().encode("hi")),
      mimeType: "text/plain",
      filename: "result.txt",
    });
    await publishOutput(lilacEventTypes.EvtAgentOutputResponseText, {
      finalText: "finished",
      statsForNerdsLine: "stats",
    });

    expect(adapter.stream?.parts.map((part) => part.type)).toEqual([
      "reasoning.status",
      "tool.status",
      "attachment.add",
      "meta.stats",
      "text.set",
    ]);
    await bridge.stop();
  });

  it("fully verifies a generated blob before pushing a Discord attachment", async () => {
    const created = await createMemoryBlobStore();
    const blobStore = created.match({
      ok: (store) => store,
      err: (error) => {
        throw error;
      },
    });
    const sourceController = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const uploadStarted = await blobStore.startUpload({
      source: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("verified output"));
          sourceController.resolve(controller);
        },
      }),
      retention: { kind: "durable" },
    });
    const controlledSource = await sourceController.promise;
    const upload = uploadStarted.match({
      ok: (value) => value,
      err: (error) => {
        throw error;
      },
    });
    const resolveStarted = Promise.withResolvers<{ readonly timeoutMs: number }>();
    const observedBlobStore = new Proxy(blobStore, {
      get(target, property, receiver) {
        if (property === "resolve") {
          return (
            handle: Parameters<BlobStore["resolve"]>[0],
            options: Parameters<BlobStore["resolve"]>[1],
          ) => {
            resolveStarted.resolve(options);
            return target.resolve(handle, options);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const bus = createLilacBus(createInMemoryRawBus());
    const adapter = new FakeAdapter();
    const requestId = `discord:chan:${crypto.randomUUID()}`;
    const bridge = await bridgeBusToAdapter({
      adapter,
      blobStore: observedBlobStore,
      bus,
      platform: "discord",
      subscriptionId: `discord-verified-output-${crypto.randomUUID()}`,
      idleTimeoutMs: 10_000,
    });

    await bus.publish(
      lilacEventTypes.EvtRequestReply,
      {},
      {
        headers: {
          request_id: requestId,
          session_id: "chan",
          request_client: "discord",
        },
      },
    );
    const publishing = bus.publish(
      lilacEventTypes.EvtAgentOutputResponseBinary,
      { blob: upload.handle, mimeType: "text/plain", filename: "verified.txt" },
      {
        headers: {
          request_id: requestId,
          session_id: "chan",
          request_client: "discord",
        },
      },
    );

    expect(await resolveStarted.promise).toEqual({ timeoutMs: 60_000 });
    expect(adapter.stream?.parts).toEqual([]);

    controlledSource.close();
    await publishing;
    const attachmentPart = adapter.stream?.parts.find((part) => part.type === "attachment.add");
    expect(attachmentPart?.type).toBe("attachment.add");
    if (attachmentPart?.type === "attachment.add") {
      expect(attachmentPart.attachment.filename).toBe("verified.txt");
      expect(new TextDecoder().decode(attachmentPart.attachment.bytes)).toBe("verified output");
    }

    await bridge.stop();
    await blobStore.close({ deadlineAtMs: Date.now() + 1_000 });
  });

  it("preserves rich subagent trees and terminal status across delayed updates and reanchor", async () => {
    const requestId = "discord:chan:msg_subagent_tree";
    const headers = discordHeaders(requestId);
    const { bus, adapter, bridge, publishReply, publishReanchor } = await startRelay(requestId);
    const publishToolCall = (data: LilacDataForType<"evt.agent.output.toolcall">) =>
      bus.publish(lilacEventTypes.EvtAgentOutputToolCall, data, { headers });

    await publishReply();
    await publishToolCall({
      toolCallId: "agent-2",
      status: "update",
      display: "subagent (general; 0/1 done)\n`- > bash bun test",
    });
    await publishToolCall({
      toolCallId: "agent-1",
      status: "update",
      display:
        "subagent (explore; gpt-5.6-sol [high]; 1/2 done)\n|- > read_file a.ts\n`- + grep auth",
    });
    await publishToolCall({
      toolCallId: "agent-1",
      status: "end",
      display: "subagent (explore; resolved)",
      ok: true,
    });
    await publishToolCall({
      toolCallId: "agent-1",
      status: "update",
      display:
        "subagent (explore; gpt-5.6-sol [high]; 2/2 done)\n|- + read_file a.ts\n`- + grep auth",
    });

    await publishReanchor();
    const canonical = {
      toolCallId: "agent-2",
      status: "update" as const,
      display: "subagent (general; 0/1 done)\n`- > bash bun test",
      ok: undefined,
      error: undefined,
    };
    const canonicalAgentOne = {
      toolCallId: "agent-1",
      status: "end" as const,
      display:
        "subagent (explore; gpt-5.6-sol [high]; 2/2 done)\n|- + read_file a.ts\n`- + grep auth",
      ok: true,
      error: undefined,
    };
    expect(adapter.streams).toHaveLength(2);
    expect(adapter.streams[1]?.parts[0]).toEqual({
      type: "tool.status",
      update: canonical,
    });
    expect(adapter.streams[1]?.parts[1]).toEqual({
      type: "tool.status",
      update: canonicalAgentOne,
    });

    await bridge.stop();
  });

  it("forwards final stats metadata before final text", async () => {
    const { adapter, bridge, publishReply, publishOutput } =
      await startRelay("discord:chan:msg_stats");
    const statsLine =
      "*[M]: gpt-5.2; [T]: ↑545,325 (NC: 196,269) ↓6,617 (R: 4,553); [TTFT]: 174.0s; [TPS]: 37.4*";

    await publishReply();
    await publishOutput(lilacEventTypes.EvtAgentOutputResponseText, {
      finalText: "final",
      statsForNerdsLine: statsLine,
    });

    expect(adapter.stream?.parts).toEqual([
      { type: "meta.stats", line: statsLine },
      { type: "text.set", text: "final" },
    ]);
    expect(adapter.stream?.finished).toBe(true);

    await bridge.stop();
  });

  it("forwards reasoning deltas into reasoning status updates", async () => {
    const requestId = "discord:chan:msg_reasoning";

    const { adapter, bridge, publishReply, publishFinal, publishOutput } =
      await startRelay(requestId);

    await publishReply();
    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaReasoning, { delta: "step 1\n" });

    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaReasoning, { delta: "step 2" });

    await publishFinal("done");

    const reasoningUpdates =
      adapter.stream?.parts.filter((p) => p.type === "reasoning.status").map((p) => p.update) ?? [];

    expect(reasoningUpdates.length).toBeGreaterThanOrEqual(1);
    expect(reasoningUpdates[0]?.detailText).toBe("step 1");
    expect(reasoningUpdates[reasoningUpdates.length - 1]?.detailText).toBe("step 1 step 2");
    expect(adapter.stream?.parts.at(-1)).toEqual({ type: "text.set", text: "done" });

    await bridge.stop();
  });

  it("preserves readability when reasoning delta splits after punctuation", async () => {
    const { adapter, bridge, publishReply, publishFinal, publishOutput } = await startRelay(
      "discord:chan:msg_reasoning_punctuation",
    );

    await publishReply();
    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaReasoning, { delta: "Done.\n" });
    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaReasoning, { delta: "Next" });
    await publishFinal("ok");

    const reasoningUpdates =
      adapter.stream?.parts.filter((p) => p.type === "reasoning.status").map((p) => p.update) ?? [];
    expect(reasoningUpdates[reasoningUpdates.length - 1]?.detailText).toBe("Done. Next");

    await bridge.stop();
  });

  it("replaces reasoning detail when sequenced chunk updates arrive", async () => {
    const requestId = "discord:chan:msg_reasoning_seq";

    const { adapter, bridge, publishReply, publishFinal, publishOutput } =
      await startRelay(requestId);

    await publishReply();

    // Start signal: starts timer with empty body.
    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaReasoning, { delta: "" });

    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaReasoning, {
      delta: "**Chunk A**\nalpha",
      seq: 1,
    });

    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaReasoning, {
      delta: "**Chunk B**\nbeta",
      seq: 2,
    });

    await publishFinal("done");

    const reasoningUpdates =
      adapter.stream?.parts.filter((p) => p.type === "reasoning.status").map((p) => p.update) ?? [];

    expect(reasoningUpdates.length).toBeGreaterThanOrEqual(3);
    expect(reasoningUpdates[0]?.detailText).toBe("");
    expect(reasoningUpdates[reasoningUpdates.length - 1]?.detailText).toBe("**Chunk B**\nbeta");

    await bridge.stop();
  });

  it("starts a relay once a connection for its output is free", async () => {
    const requestId = "discord:chan:msg_no_connection";
    let refusals = 1;
    const dispositions: string[] = [];
    const timeouts = new Set<() => void>();
    const { adapter, bridge, publishReply, publishFinal } = await startRelay(requestId, {
      failStartForTopic: (topic) => topic === outReqTopic(requestId) && refusals-- > 0,
      onDelivery: ({ topic, disposition }) => {
        if (topic === "evt.request") dispositions.push(disposition);
      },
      scheduleIdleTimeout: (callback) => {
        timeouts.add(callback);
        return () => timeouts.delete(callback);
      },
    });

    await publishReply();
    expect(dispositions).toEqual(["commit"]);
    expect(adapter.typingStarts).toHaveLength(1);
    // A timer that a failed start leaves behind would later end the relay of the next one.
    expect(timeouts.size).toBe(1);

    await publishFinal("done");
    expect(adapter.stream?.finished).toBe(true);
    expect(timeouts.size).toBe(0);

    await bridge.stop();
  });

  it("gives a reply that waits for a connection back when the bridge stops", async () => {
    const requestId = "discord:chan:msg_stop_without_connection";
    let starts = 0;
    const refused = Promise.withResolvers<void>();
    const dispositions: string[] = [];
    const { adapter, bridge, publishReply } = await startRelay(requestId, {
      failStartForTopic: (topic) => {
        if (topic !== outReqTopic(requestId)) return false;
        starts += 1;
        refused.resolve();
        return true;
      },
      onDelivery: ({ topic, disposition }) => {
        if (topic === "evt.request") dispositions.push(disposition);
      },
    });

    const delivered = publishReply();
    await refused.promise;
    await bridge.stop();
    await delivered;

    expect(dispositions).toEqual(["retry"]);
    expect(starts).toBe(1);
    expect(adapter.typingStarts).toHaveLength(0);
  });

  it("does not start a relay twice for duplicate reply events", async () => {
    const requestId = "discord:chan:msg_2";

    const { adapter, bridge, publishReply, publishFinal } = await startRelay(requestId);

    await publishReply();
    await publishReply();
    await publishFinal("done");

    expect(adapter.lastStart).not.toBeNull();
    expect(adapter.stream?.finished).toBe(true);

    expect(adapter.typingStarts).toEqual([{ platform: "discord", channelId: "chan" }]);
    expect(adapter.typingStops).toBe(1);

    await bridge.stop();
  });

  describe("several runs under one request ID", () => {
    /** The first answer is published, but its message is still being posted. */
    async function startSlowFirstAnswer(requestId: string) {
      const relay = await startRelay(requestId);
      await relay.publishReply();
      const finishing = Promise.withResolvers<void>();
      const posted = Promise.withResolvers<void>();
      relay.adapter.stream!.waitToFinish = () => {
        finishing.resolve();
        return posted.promise;
      };
      const firstAnswer = relay.publishFinal("Answer one.");
      await finishing.promise;
      return { ...relay, firstAnswer, postFirstAnswer: posted.resolve };
    }

    it("posts the answer of a run that starts after the first relay ended", async () => {
      const { adapter, bridge, publishReply, publishDelta, publishFinal } =
        await startRelay("discord:chan:second_run");

      await publishReply();
      await publishFinal("Answer one.");
      await publishReply();
      await publishDelta("Answer");
      await publishFinal("Answer two.");

      expect(finishedAnswers(adapter)).toEqual(["Answer one.", "Answer two."]);
      await bridge.stop();
    });

    it("posts the answers of runs that wait for a slow relay, in order", async () => {
      const { adapter, bridge, publishReply, publishFinal, firstAnswer, postFirstAnswer } =
        await startSlowFirstAnswer("discord:chan:slow_relay");

      // A publication of output ends only when the slow relay has taken it.
      const published = [firstAnswer];
      await publishReply();
      published.push(publishFinal("Error: provider unavailable"));
      await publishReply();
      published.push(publishFinal("Answer three."));
      expect(adapter.starts).toHaveLength(1);
      postFirstAnswer();
      await Promise.all(published);
      await bridge.beginDrain();

      expect(finishedAnswers(adapter)).toEqual([
        "Answer one.",
        "Error: provider unavailable",
        "Answer three.",
      ]);
      await bridge.stop();
    });

    it("ignores a reply event that is delivered again after its answer was posted", async () => {
      const { adapter, bridge, publishReply, publishFinal, redeliverRequestEvent } =
        await startRelay("discord:chan:redelivered_reply");

      await publishReply();
      await publishFinal("Answer one.");
      await publishReply();
      await redeliverRequestEvent(0);
      await publishFinal("Answer two.");
      await redeliverRequestEvent(0);
      await redeliverRequestEvent(1);

      expect(adapter.starts).toHaveLength(2);
      expect(finishedAnswers(adapter)).toEqual(["Answer one.", "Answer two."]);
      await bridge.stop();
    });

    it("recovers a later run without editing or repeating the earlier answer", async () => {
      const { transcriptStore } = recordingTranscriptStore({
        listSurfaceMessagesForRequest: () => [
          { platform: "discord", channelId: "chan", messageId: "m_answer_one" },
        ],
      });
      const { adapter, bridge, publishReply, publishDelta, publishFinal } = await startRelay(
        "discord:chan:recovered_second_run",
        { transcriptStore },
      );

      await publishFinal("Answer one.");
      await publishDelta("Answer");
      await publishReply();
      await publishFinal("Answer two.");

      expect(adapter.starts).toHaveLength(1);
      expect(adapter.lastStart?.opts?.resumeAt).toBeUndefined();
      expect(finishedAnswers(adapter)).toEqual(["Answer two."]);
      await bridge.stop();
    });

    it("lets a cancel of a waiting run leave the earlier answer alone", async () => {
      const requestId = "discord:chan:cancel_waiting_run";
      const { bus, adapter, bridge, publishReply, publishFinal, firstAnswer, postFirstAnswer } =
        await startSlowFirstAnswer(requestId);

      await publishReply();
      await bus.publish(lilacEventTypes.CmdRequestMessage, interruptRequest({ cancel: true }), {
        headers: discordHeaders(requestId),
      });
      const cancelled = publishFinal("Cancelled.");
      postFirstAnswer();
      await Promise.all([firstAnswer, cancelled]);
      await bridge.beginDrain();

      expect(finishedAnswers(adapter)).toEqual(["Answer one.", "Cancelled."]);
      await bridge.stop();
    });

    it("lets a cancel of the newest run leave a complete answer that still waits", async () => {
      const requestId = "discord:chan:cancel_newest_run";
      const { bus, adapter, bridge, publishReply, publishFinal, firstAnswer, postFirstAnswer } =
        await startSlowFirstAnswer(requestId);

      await publishReply();
      const secondAnswer = publishFinal("Answer two.");
      await publishReply();
      await bus.publish(lilacEventTypes.CmdRequestMessage, interruptRequest({ cancel: true }), {
        headers: discordHeaders(requestId),
      });
      const cancelled = publishFinal("Cancelled.");
      postFirstAnswer();
      await Promise.all([firstAnswer, secondAnswer, cancelled]);
      await bridge.beginDrain();

      expect(finishedAnswers(adapter)).toEqual(["Answer one.", "Answer two.", "Cancelled."]);
      await bridge.stop();
    });
  });

  it("does not open a new output lane when a reanchor waits for the final post", async () => {
    const { adapter, bridge, publishReply, publishReanchor, publishFinal } = await startRelay(
      "discord:chan:reanchor_during_final_post",
    );
    await publishReply();
    const finishing = Promise.withResolvers<void>();
    const posted = Promise.withResolvers<void>();
    adapter.stream!.waitToFinish = () => {
      finishing.resolve();
      return posted.promise;
    };

    const answer = publishFinal("Done.");
    await finishing.promise;
    const reanchor = publishReanchor();
    posted.resolve();
    await Promise.all([answer, reanchor]);

    expect(adapter.starts).toHaveLength(1);
    expect(finishedAnswers(adapter)).toEqual(["Done."]);
    await bridge.stop();
  });

  it("reanchors an active discord relay and continues streaming", async () => {
    const requestId = "discord:chan:msg_3";

    const { adapter, bridge, publishReply, publishReanchor, publishDelta, publishFinal } =
      await startRelay(requestId);

    await publishReply();
    await publishDelta("a");
    await publishReanchor();
    await publishDelta("b");
    await publishFinal("ab");

    expect(adapter.starts.length).toBe(2);
    expect(adapter.starts[0]?.opts?.replyTo?.messageId).toBe("msg_3");
    expect(adapter.starts[1]?.opts?.replyTo?.messageId).toBe("msg_3");
    expect(adapter.starts[0]?.opts?.requestStartedAtMs).toBeTypeOf("number");
    expect(adapter.starts[1]?.opts?.requestStartedAtMs).toBe(
      adapter.starts[0]?.opts?.requestStartedAtMs,
    );

    expect(adapter.streams.length).toBe(2);
    expect(adapter.streams[0]?.aborted).toBe("reanchor");

    expect(adapter.streams[0]?.parts).toEqual([{ type: "text.delta", delta: "a" }]);

    expect(adapter.streams[1]?.parts).toEqual([
      { type: "text.delta", delta: "b" },
      { type: "text.set", text: "b" },
    ]);

    expect(adapter.streams[1]?.finished).toBe(true);

    await bridge.stop();
  });

  it.each([
    { platform: "github" as const, channelId: "chan", messageId: "other-platform" },
    { platform: "discord" as const, channelId: "other", messageId: "other-session" },
  ])(
    "commits invalid reanchor target $messageId without switching output lanes",
    async (replyTo) => {
      const deliveries: DeliveryObservation[] = [];
      const requestId = "discord:chan:invalid_reanchor";
      const { bus, adapter, bridge, publishReply } = await startRelay(requestId, {
        onDelivery: (delivery) => deliveries.push(delivery),
      });

      await publishReply();
      await bus.publish(
        lilacEventTypes.CmdSurfaceOutputReanchor,
        { inheritReplyTo: false, replyTo },
        { headers: discordHeaders(requestId) },
      );

      expect(adapter.streams).toHaveLength(1);
      expect(adapter.streams[0]?.aborted).toBeUndefined();
      expect(deliveries.at(-1)).toMatchObject({ topic: "cmd.surface", disposition: "commit" });
      await bridge.stop();
    },
  );

  it("uses interrupt reanchor abort reason for interrupt-mode reanchors", async () => {
    const requestId = "discord:chan:msg_interrupt_reanchor";
    const { bus, adapter, bridge, publishReply } = await startRelay(requestId);

    await publishReply();
    await bus.publish(
      lilacEventTypes.CmdSurfaceOutputReanchor,
      { inheritReplyTo: true, mode: "interrupt" },
      { headers: discordHeaders(requestId) },
    );

    expect(adapter.streams.length).toBe(2);
    expect(adapter.streams[0]?.aborted).toBe("reanchor_interrupt");

    await bridge.stop();
  });

  it.each([
    ["uses full final text mode", "", "full"],
    ["keeps continuation slicing", " in inline mode", "continuation"],
  ] as const)("%s across multiple reanchors%s", async (_behavior, _suffix, finalTextMode) => {
    const adapter = new FakeAdapter();
    adapter.outputFinalTextMode = finalTextMode;
    const { bridge, publishReply, publishReanchor, publishDelta, publishFinal } = await startRelay(
      "discord:chan:msg_reanchor_final_text",
      { adapter },
    );

    await publishReply();
    await publishDelta("a");
    await publishReanchor();
    await publishDelta("b");
    await publishReanchor();
    await publishDelta("c");
    await publishFinal("abc");

    expect(adapter.streams.map((stream) => stream.aborted)).toEqual([
      "reanchor",
      "reanchor",
      undefined,
    ]);
    expect(adapter.streams[2]?.parts.at(-1)).toEqual({ type: "text.set", text: "c" });

    await bridge.stop();
  });

  it("defers OpenAI phase splitting until terminal finalization", async () => {
    const requestId = "discord:chan:msg_phase_split";
    const { adapter, bridge, publishReply, publishFinal, publishOutput } =
      await startRelay(requestId);

    await publishReply();
    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaText, {
      delta: "NO_",
      phase: "commentary",
    });
    await publishOutput(lilacEventTypes.EvtAgentOutputToolCall, {
      toolCallId: "call-1",
      status: "start",
      display: "read_file",
    });
    await publishOutput(lilacEventTypes.EvtAgentOutputToolCall, {
      toolCallId: "call-1",
      status: "end",
      display: "read_file",
      ok: true,
    });
    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaText, {
      delta: " ",
      phase: "final_answer",
    });
    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaText, {
      delta: "\n\nFinal answer.",
      phase: "final_answer",
      phaseBoundaryPrefixChars: 2,
    });
    await publishFinal("NO_ \n\nFinal answer.");

    expect(adapter.streams).toHaveLength(1);
    expect(adapter.streams[0]?.aborted).toBeUndefined();
    expect(adapter.streams[0]?.parts).toEqual([
      {
        type: "tool.status",
        update: {
          toolCallId: "call-1",
          status: "start",
          display: "read_file",
          ok: undefined,
          error: undefined,
        },
      },
      {
        type: "tool.status",
        update: {
          toolCallId: "call-1",
          status: "end",
          display: "read_file",
          ok: true,
          error: undefined,
        },
      },
      { type: "text.delta", delta: "NO_ ", phase: "final_answer" },
      { type: "text.delta", delta: "\n\nFinal answer.", phase: "final_answer" },
      {
        type: "text.set",
        text: "NO_ \n\nFinal answer.",
        phase: "final_answer",
        finalSegments: ["NO_", " Final answer."],
      },
    ]);
    expect(adapter.streams[0]?.finished).toBe(true);

    await bridge.stop();
  });

  it("restores retained commentary phase before a later final answer", async () => {
    const requestId = "discord:chan:msg_phase_reset";
    const { adapter, bridge, publishReply, publishFinal, publishOutput } =
      await startRelay(requestId);
    await publishReply();
    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaText, {
      delta: "Retained commentary.",
      phase: "commentary",
    });
    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaText, {
      delta: "Transient commentary.",
      phase: "commentary",
    });
    await publishOutput(lilacEventTypes.EvtAgentOutputTextReset, {
      text: "Retained commentary.",
      phase: "commentary",
    });
    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaText, {
      delta: " ",
      phase: "final_answer",
    });
    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaText, {
      delta: "\n\nVisible final answer.",
      phase: "final_answer",
      phaseBoundaryPrefixChars: 2,
    });
    await publishOutput(lilacEventTypes.EvtAgentOutputTextReset, {
      text: "Retained commentary. \n\nVisible final answer.",
      phase: "final_answer",
    });
    await publishFinal("Retained commentary. \n\nVisible final answer.");

    expect(adapter.streams).toHaveLength(1);
    expect(adapter.streams[0]?.parts).toEqual([
      { type: "text.delta", delta: "Retained commentary.", phase: "commentary" },
      { type: "text.delta", delta: "Transient commentary.", phase: "commentary" },
      { type: "text.set", text: "Retained commentary.", phase: "commentary" },
      { type: "text.delta", delta: " \n\nVisible final answer.", phase: "final_answer" },
      {
        type: "text.set",
        text: "Retained commentary. \n\nVisible final answer.",
        phase: "final_answer",
      },
      {
        type: "text.set",
        text: "Retained commentary. \n\nVisible final answer.",
        phase: "final_answer",
        finalSegments: ["Retained commentary.", " Visible final answer."],
      },
    ]);
    expect(adapter.streams[0]?.finished).toBe(true);
    await bridge.stop();
  });

  it("keeps full final text behavior in full mode without reanchor", async () => {
    const adapter = new FakeAdapter();
    adapter.outputFinalTextMode = "full";

    const requestId = "discord:chan:msg_full_mode_no_reanchor";

    const { bridge, publishReply, publishDelta, publishFinal } = await startRelay(requestId, {
      adapter,
    });

    await publishReply();
    await publishDelta("a");
    await publishDelta("b");
    await publishFinal("ab");

    expect(adapter.streams).toHaveLength(1);
    expect(adapter.streams[0]?.parts.at(-1)).toEqual({ type: "text.set", text: "ab" });

    await bridge.stop();
  });

  it("refreshes final text mode when reanchor starts a new stream", async () => {
    const adapter = new FakeAdapter();
    adapter.outputFinalTextModesByStart = ["continuation", "full"];

    const requestId = "discord:chan:msg_reanchor_mode_refresh";

    const { bridge, publishReply, publishReanchor, publishDelta, publishFinal } = await startRelay(
      requestId,
      {
        adapter,
      },
    );

    await publishReply();
    await publishDelta("a");
    await publishReanchor();
    await publishDelta("b");
    await publishFinal("ab");

    expect(adapter.streams).toHaveLength(2);
    expect(adapter.streams[0]?.aborted).toBe("reanchor");
    expect(adapter.streams[1]?.parts.at(-1)).toEqual({ type: "text.set", text: "b" });

    await bridge.stop();
  });

  it("reanchors with reasoning/tool replay but without prior text replay", async () => {
    const requestId = "discord:chan:msg_reanchor_reasoning_tools";

    const {
      adapter,
      bridge,
      publishReply,
      publishReanchor,
      publishDelta,
      publishFinal,
      publishOutput,
    } = await startRelay(requestId);

    await publishReply();
    await publishDelta("a");
    await publishOutput(lilacEventTypes.EvtAgentOutputToolCall, {
      toolCallId: "tool-1",
      status: "start",
      display: "bash ls",
    });

    await publishOutput(lilacEventTypes.EvtAgentOutputDeltaReasoning, {
      delta: "thinking",
      seq: 1,
    });

    await publishReanchor();
    await publishFinal("a");

    expect(adapter.streams).toHaveLength(2);
    expect(adapter.streams[0]?.aborted).toBe("reanchor");

    const stream2 = adapter.streams[1]!;
    expect(stream2.parts[0]?.type).toBe("reasoning.status");
    if (stream2.parts[0]?.type === "reasoning.status") {
      expect(stream2.parts[0].update.detailText).toBe("thinking");
    }
    expect(stream2.parts[1]).toEqual({
      type: "tool.status",
      update: {
        toolCallId: "tool-1",
        status: "start",
        display: "bash ls",
        ok: undefined,
        error: undefined,
      },
    });
    expect(stream2.parts.at(-1)).toEqual({ type: "text.set", text: "" });
    expect(stream2.parts.some((p) => p.type === "text.set" && p.text === "a")).toBe(false);

    await bridge.stop();
  });

  it("skips empty post-reanchor stream when no new content exists", async () => {
    const requestId = "discord:chan:msg_reanchor_empty_noop";

    const { adapter, bridge, publishReply, publishReanchor, publishDelta, publishFinal } =
      await startRelay(requestId);

    await publishReply();
    await publishDelta("a");
    await publishReanchor();
    await publishFinal("a");

    expect(adapter.streams).toHaveLength(2);
    expect(adapter.streams[0]?.aborted).toBe("reanchor");
    expect(adapter.streams[1]?.aborted).toBe("skip");
    expect(adapter.streams[1]?.finished).toBe(false);
    expect(adapter.streams[1]?.parts).toEqual([]);

    await bridge.stop();
  });

  it.each([
    ["no new content", "a", ["unseen"]],
    ["new content", "ab", ["unseen", "m_out_2", "m_out"]],
  ])(
    "keeps and links what a lane posted while it ended, after %s",
    async (_name, finalText, linkedIds) => {
      const { linked, transcriptStore } = recordingTranscriptStore();
      const { adapter, bridge, publishReply, publishReanchor, publishDelta, publishFinal } =
        await startRelay("discord:chan:msg_reanchor_posts", { transcriptStore });
      await publishReply();
      const unseen: MsgRef = { platform: "discord", channelId: "chan", messageId: "unseen" };
      adapter.streams[0]!.onAbort = () => adapter.starts[0]?.opts?.onMessageCreated?.(unseen);
      await publishDelta("a");
      linked.length = 0;

      await publishReanchor();
      expect(linked).toEqual([]);
      await publishFinal(finalText);

      expect(adapter.deletedMsgs).toEqual([]);
      expect(linked.map((ref) => ref.messageId)).toEqual(linkedIds);

      await bridge.stop();
    },
  );

  it("cancels an active relay on cmd.request cancel and clears typing", async () => {
    const requestId = "discord:chan:msg_cancel";

    const { bus, adapter, bridge, publishReply } = await startRelay(requestId);

    await publishReply();

    expect(adapter.typingStarts).toEqual([{ platform: "discord", channelId: "chan" }]);

    await bus.publish(
      lilacEventTypes.CmdRequestMessage,
      interruptRequest({ cancel: true, requiresActive: true }),
      { headers: discordHeaders(requestId) },
    );

    expect(adapter.stream?.aborted).toBe("cancel");
    expect(adapter.typingStops).toBe(1);

    await bridge.stop();
  });

  it("does not cancel an active relay for inherited or accessor raw controls", async () => {
    const requestId = "discord:chan:msg_hostile_cancel";
    const { bus, adapter, bridge, publishReply } = await startRelay(requestId);
    await publishReply();

    let getterCalls = 0;
    const hostileRaw = Object.setPrototypeOf({}, { cancel: true });
    Object.defineProperty(hostileRaw, "cancel", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("hostile cancel getter must not run");
      },
    });
    await bus.publish(lilacEventTypes.CmdRequestMessage, interruptRequest(hostileRaw), {
      headers: discordHeaders(requestId),
    });

    expect(adapter.stream?.aborted).toBeUndefined();
    expect(adapter.typingStops).toBe(0);
    expect(getterCalls).toBe(0);
    await bridge.stop();
  });

  it("stops typing on failed lifecycle and still delivers final output", async () => {
    const requestId = "discord:chan:msg_failed_lifecycle";

    const { bus, adapter, bridge, publishReply, publishFinal } = await startRelay(requestId);

    await publishReply();

    expect(adapter.typingStarts).toEqual([{ platform: "discord", channelId: "chan" }]);

    await bus.publish(
      lilacEventTypes.EvtRequestLifecycleChanged,
      { state: "failed", detail: "boom" },
      { headers: discordHeaders(requestId) },
    );

    expect(adapter.typingStops).toBe(1);
    expect(adapter.stream?.finished).toBe(false);

    await publishFinal("Error: boom");

    expect(adapter.stream?.parts).toEqual([{ type: "text.set", text: "Error: boom" }]);
    expect(adapter.stream?.finished).toBe(true);
    // Lifecycle-triggered typing stop is idempotent with relay stop.
    expect(adapter.typingStops).toBe(1);

    await bridge.stop();
  });

  it.each(["live", "recovered"])(
    "withdraws a %s Discord preview before the next reply",
    async (mode) => {
      const adapter = new FakeAdapter();
      const requestId = "discord:chan:skip-preview";
      const headers = discordHeaders(requestId);
      const store = new TemporaryTranscriptStore();
      const preview: MsgRef = {
        platform: "discord",
        channelId: "chan",
        messageId: mode === "live" ? "m_out_1" : "before_restart",
      };
      const firstChunk = { ...preview, messageId: "first_chunk" };
      const earlierReply = { ...preview, messageId: "earlier_reply" };
      if (mode === "recovered") {
        store.linkSurfaceMessagesToRequest({
          requestId,
          created: [earlierReply, firstChunk, preview],
          last: preview,
        });
        spyOn(adapter, "planReplyChain").mockImplementation(async (child) => {
          const parent =
            child.messageId === preview.messageId
              ? firstChunk
              : { ...preview, messageId: "user_followup" };
          return Result.ok([parent, child]);
        });
      }
      const { bus, bridge } = await startRelay(requestId, {
        adapter,
        subscriptionId: "skip-preview",
        transcriptStore: store,
      });
      try {
        await bus.publish(lilacEventTypes.EvtRequestReply, {}, { headers });
        if (mode === "live") {
          await bus.publish(
            lilacEventTypes.EvtAgentOutputDeltaReasoning,
            { delta: "Checking." },
            { headers },
          );
          await bus.publish(
            lilacEventTypes.EvtAgentOutputDeltaText,
            { delta: "Draft." },
            { headers },
          );
          expect(adapter.streams[0]?.parts).toContainEqual({ type: "text.delta", delta: "Draft." });
        } else {
          expect(adapter.lastStart?.opts?.resumeAt).toEqual(preview);
        }
        await bus.publish(
          lilacEventTypes.EvtAgentOutputTextReset,
          { text: "", discardPreview: true },
          { headers },
        );
        expect(adapter.deletedMsgs).toEqual(mode === "live" ? [preview] : [preview, firstChunk]);
        expect(store.listSurfaceMessagesForRequest({ requestId })).toEqual(
          mode === "live" ? [] : [earlierReply],
        );
        expect(adapter.streams[1]?.parts).toEqual([]);
        await bus.publish(
          lilacEventTypes.EvtAgentOutputDeltaText,
          { delta: "Finished." },
          { headers },
        );
        await bus.publish(
          lilacEventTypes.EvtAgentOutputResponseText,
          { finalText: "Finished." },
          { headers },
        );
        expect(adapter.streams[1]?.finished).toBe(true);
        expect(adapter.streams[1]?.parts).toEqual([
          { type: "text.delta", delta: "Finished." },
          { type: "text.set", text: "Finished." },
        ]);
      } finally {
        await bridge.stop();
        store.close();
      }
    },
  );

  it.each([
    ["succeeds", Result.ok(false)],
    [
      "fails",
      Result.err(
        new TranscriptStoreSqliteDriverFailure({
          operation: "delete-unlinked-checkpoint-candidate",
          code: "SQLITE_IOERR",
          message: "cleanup failed",
        }),
      ),
    ],
  ])("finishes skip cleanup when checkpoint candidate deletion %s", async (_outcome, deletion) => {
    const unlinked: Array<{ platform: string; channelId: string; messageId: string }> = [];
    const deletedCandidates: string[] = [];
    const requestId = "discord:chan:msg_skip";
    const { linked, transcriptStore } = recordingTranscriptStore({
      unlinkSurfaceMessage: (input) => {
        unlinked.push(input);
        return Result.ok({ requestId, checkpointDeleted: false });
      },
      deleteUnlinkedCheckpointCandidate: (input) => {
        deletedCandidates.push(input.requestId);
        return deletion;
      },
    });

    const { adapter, bridge, publishReply, publishDelta, publishFinal } = await startRelay(
      requestId,
      {
        transcriptStore,
      },
    );

    await publishReply();
    await publishDelta("working");
    await publishFinal("NO_REPLY");

    expect(adapter.stream?.aborted).toBe("skip");
    expect(adapter.stream?.finished).toBe(false);
    expect(adapter.deletedMsgs).toHaveLength(1);
    expect(adapter.deletedMsgs[0]).toEqual({
      platform: "discord",
      channelId: "chan",
      messageId: "m_out_1",
    });
    expect(adapter.stream?.parts).toEqual([{ type: "text.delta", delta: "working" }]);
    expect(linked).toEqual([{ platform: "discord", channelId: "chan", messageId: "m_out_1" }]);
    expect(unlinked).toEqual(linked);
    expect(deletedCandidates).toEqual([requestId]);
    expect(adapter.typingStops).toBe(1);

    await bridge.stop();
  });

  it("finishes skip cleanup when checkpoint candidate deletion fails", async () => {
    const deletedCandidates: string[] = [];
    const requestId = "discord:chan:msg_skip_cleanup_failure";
    const { transcriptStore } = recordingTranscriptStore({
      deleteUnlinkedCheckpointCandidate: (input) => {
        deletedCandidates.push(input.requestId);
        return Result.err(
          new TranscriptStoreSqliteDriverFailure({
            operation: "delete-unlinked-checkpoint-candidate",
            code: "SQLITE_IOERR",
            message: "cleanup failed",
          }),
        );
      },
    });
    const { adapter, bridge, publishReply, publishFinal } = await startRelay(requestId, {
      transcriptStore,
    });

    await publishReply();
    await publishFinal("NO_REPLY");

    expect(adapter.stream?.aborted).toBe("skip");
    expect(deletedCandidates).toEqual([requestId]);
    expect(adapter.typingStops).toBe(1);

    await bridge.stop();
  });

  it.each([
    ["NO_REPLY", ["NO_", "REPLY  "]],
    [`"NO_REPLY"`, [`"NO_`, `REPLY"  `]],
  ])("buffers %s deltas so sentinel text is never shown", async (finalText, deltas) => {
    const { adapter, bridge, publishReply, publishDelta, publishFinal } = await startRelay(
      "discord:chan:msg_skip_buffered",
    );

    await publishReply();
    for (const delta of deltas) await publishDelta(delta);
    await publishFinal(finalText);

    expect(adapter.stream?.aborted).toBe("skip");
    expect(adapter.stream?.parts).toEqual([]);
    expect(adapter.deletedMsgs).toHaveLength(0);

    await bridge.stop();
  });

  it("flushes buffered NO_REPLY prefix when reply becomes visible", async () => {
    const { adapter, bridge, publishReply, publishDelta, publishFinal } = await startRelay(
      "discord:chan:msg_visible_after_prefix",
    );

    await publishReply();
    await publishDelta("NO_RE");
    await publishDelta("PLY because ...");
    await publishFinal("NO_REPLY because ...");

    expect(adapter.stream?.parts).toEqual([
      { type: "text.delta", delta: "NO_REPLY because ..." },
      { type: "text.set", text: "NO_REPLY because ..." },
    ]);
    expect(adapter.stream?.finished).toBe(true);

    await bridge.stop();
  });

  it("dead-letters relay mutations with conflicting active correlation", async () => {
    const deliveries: DeliveryObservation[] = [];
    const requestId = "discord:chan:correlated";
    const { bus, adapter, bridge, publishReply } = await startRelay(requestId, {
      onDelivery: (delivery) => deliveries.push(delivery),
      subscriptionId: "active-correlation",
    });
    await publishReply();
    await bus.publish(
      lilacEventTypes.CmdSurfaceOutputReanchor,
      { inheritReplyTo: true },
      { headers: discordHeaders(requestId, "other") },
    );
    await bus.publish(lilacEventTypes.CmdRequestMessage, interruptRequest({ cancel: true }), {
      headers: discordHeaders(requestId, "other"),
    });
    await bus.publish(
      lilacEventTypes.EvtRequestLifecycleChanged,
      { state: "failed" },
      {
        headers: {
          request_id: requestId,
          session_id: "chan",
          request_client: "github",
        },
      },
    );
    await bus.publish(
      lilacEventTypes.EvtAgentOutputDeltaText,
      { delta: "must not render" },
      { headers: discordHeaders(requestId, "other") },
    );
    await bus.publish(lilacEventTypes.CmdRequestMessage, interruptRequest({ cancel: true }), {
      headers: { request_id: requestId, request_client: "discord" },
    });
    await bus.publish(
      lilacEventTypes.CmdSurfaceOutputReanchor,
      { inheritReplyTo: true },
      { headers: { request_id: requestId, session_id: "chan" } },
    );
    await bus.publish(
      lilacEventTypes.EvtRequestLifecycleChanged,
      { state: "failed" },
      { headers: { request_id: requestId, request_client: "discord" } },
    );

    expect(deliveries.slice(-7).map((delivery) => delivery.disposition)).toEqual([
      "dead-letter",
      "dead-letter",
      "dead-letter",
      "dead-letter",
      "dead-letter",
      "dead-letter",
      "dead-letter",
    ]);
    expect(adapter.streams).toHaveLength(1);
    expect(adapter.stream?.aborted).toBeUndefined();
    expect(adapter.stream?.parts).toEqual([]);
    expect(adapter.typingStops).toBe(0);
    await bridge.stop();
  });

  it("preserves terminal-before-relay platform and session correlation", async () => {
    const deliveries: DeliveryObservation[] = [];
    const requestId = "discord:chan:terminal-first";
    const { bus, adapter, bridge, publishReply } = await startRelay(requestId, {
      onDelivery: (delivery) => deliveries.push(delivery),
      subscriptionId: "terminal-first-correlation",
    });
    await bus.publish(
      lilacEventTypes.EvtRequestLifecycleChanged,
      { state: "resolved" },
      { headers: discordHeaders(requestId) },
    );
    await bus.publish(
      lilacEventTypes.EvtRequestReply,
      {},
      { headers: discordHeaders(requestId, "other") },
    );
    expect(deliveries.at(-1)?.disposition).toBe("dead-letter");
    expect(adapter.streams).toHaveLength(0);

    await publishReply();
    expect(adapter.streams).toHaveLength(1);
    expect(adapter.typingStarts).toHaveLength(1);
    expect(adapter.typingStops).toBe(1);
    await bridge.stop();
  });

  it("dead-letters incomplete headers only after an output becomes surface-bound", async () => {
    const deliveries: DeliveryObservation[] = [];
    const bus = createLilacBus(
      createInMemoryRawBus((delivery) => deliveries.push(delivery), undefined, false),
    );
    const adapter = new FakeAdapter();
    const requestId = "discord:chan:missing-output-correlation";
    const bridge = await bridgeBusToAdapter({
      adapter,
      bus,
      platform: "discord",
      subscriptionId: "missing-output-correlation",
      idleTimeoutMs: 10_000,
    });
    await bus.publish(
      lilacEventTypes.EvtAgentOutputDeltaText,
      { delta: "not surface-bound yet" },
      { headers: { request_id: requestId } },
    );
    expect(deliveries).toEqual([]);

    await bus.publish(
      lilacEventTypes.EvtRequestReply,
      {},
      {
        headers: {
          request_id: requestId,
          session_id: "chan",
          request_client: "discord",
        },
      },
    );
    await bus.publish(
      lilacEventTypes.EvtAgentOutputResponseText,
      { finalText: "must not finalize" },
      { headers: { request_id: requestId } },
    );
    expect(deliveries.at(-1)?.disposition).toBe("dead-letter");
    expect(adapter.stream?.parts).toEqual([]);
    expect(adapter.stream?.finished).toBe(false);
    expect(adapter.typingStops).toBe(0);
    await bridge.stop();
  });

  it("requires an exact request_client match across relay-consumed event paths", async () => {
    const deliveries: DeliveryObservation[] = [];
    const requestId = "discord:chan:mismatch";
    const { bus, adapter, bridge, publishReply, publishReanchor } = await startRelay(requestId, {
      onDelivery: (delivery) => deliveries.push(delivery),
    });
    const githubHeaders = { ...discordHeaders(requestId), request_client: "github" as const };

    await bus.publish(lilacEventTypes.EvtRequestReply, {}, { headers: githubHeaders });
    expect(adapter.streams).toHaveLength(0);
    expect(deliveries.at(-1)).toMatchObject({ topic: "evt.request", disposition: "commit" });

    await publishReply();
    expect(adapter.stream).not.toBeNull();

    await bus.publish(
      lilacEventTypes.CmdSurfaceOutputReanchor,
      { inheritReplyTo: true },
      { headers: githubHeaders },
    );
    await bus.publish(
      lilacEventTypes.CmdRequestMessage,
      interruptRequest({ cancel: true, requiresActive: true }),
      { headers: githubHeaders },
    );
    expect(adapter.streams).toHaveLength(1);
    expect(adapter.streams[0]?.aborted).toBeUndefined();

    await publishReanchor();
    expect(adapter.streams).toHaveLength(2);

    await bus.publish(
      lilacEventTypes.CmdRequestMessage,
      interruptRequest({ cancel: true, requiresActive: true }),
      { headers: discordHeaders(requestId) },
    );
    expect(adapter.streams[1]?.aborted).toBe("cancel");

    await bridge.stop();
  });

  it("dead-letters missing request_client headers in every relay consumer", async () => {
    const deliveries: DeliveryObservation[] = [];
    const { bus, bridge } = await startRelay("missing-client", {
      onDelivery: (delivery) => deliveries.push(delivery),
    });

    await bus.publish(
      lilacEventTypes.CmdRequestMessage,
      { requestDeliveryId: crypto.randomUUID(), queue: "prompt", messages: [] },
      { headers: { request_id: "missing-client-cmd", session_id: "chan" } },
    );
    await bus.publish(
      lilacEventTypes.CmdSurfaceOutputReanchor,
      { inheritReplyTo: true },
      { headers: { request_id: "missing-client-surface", session_id: "chan" } },
    );
    await bus.publish(
      lilacEventTypes.EvtRequestReply,
      {},
      { headers: { request_id: "missing-client-event", session_id: "chan" } },
    );

    expect(deliveries.map(({ topic, disposition }) => ({ topic, disposition }))).toEqual([
      { topic: "cmd.request", disposition: "dead-letter" },
      { topic: "cmd.surface", disposition: "dead-letter" },
      { topic: "evt.request", disposition: "dead-letter" },
    ]);
    expect(deliveries.every((delivery) => !delivery.contextHasCommit)).toBe(true);

    await bridge.stop();
  });

  it("logs the redacted narrow acknowledgement cleanup envelope", () => {
    const calls: Array<{ message: string; context: unknown }> = [];
    const requestId = "github:octo/repo#12:12";
    logIngressAcknowledgementCleanupFailure({
      logger: {
        warn: (message, context) => calls.push({ message, context }),
      },
      error: new SurfaceIngressAcknowledgementCleanupFailed({
        cause: {
          errorTag: "GithubAcknowledgementDeleteFailed",
          errorMessage: "Failed to delete GitHub acknowledgement reaction",
        },
        message: "Failed to clear surface ingress acknowledgement",
      }),
      requestId,
      sessionId: "octo/repo#12",
    });

    expect(calls).toEqual([
      {
        message: "failed to clear ingress acknowledgement",
        context: {
          requestId,
          sessionId: "octo/repo#12",
          errorTag: "SurfaceIngressAcknowledgementCleanupFailed",
          errorMessage: "Failed to clear surface ingress acknowledgement",
          causeErrorTag: "GithubAcknowledgementDeleteFailed",
          causeErrorMessage: "Failed to delete GitHub acknowledgement reaction",
        },
      },
    ]);
  });

  it("commits a previously swallowed reanchor side-effect failure", async () => {
    const deliveries: DeliveryObservation[] = [];
    const requestId = "discord:chan:reanchor_failure";
    const { adapter, bridge, publishReply, publishReanchor } = await startRelay(requestId, {
      onDelivery: (delivery) => deliveries.push(delivery),
    });

    await publishReply();
    adapter.failNextStart = true;
    await publishReanchor();

    expect(deliveries.at(-1)).toMatchObject({
      topic: "cmd.surface",
      disposition: "commit",
      contextHasCommit: false,
    });

    await bridge.stop();
  });

  it("stops failed tail processing without advancing the relay cursor", async () => {
    const deliveries: DeliveryObservation[] = [];
    const requestId = "discord:chan:tail_failure";
    const { adapter, bridge, publishReply, publishDelta } = await startRelay(requestId, {
      onDelivery: (delivery) => deliveries.push(delivery),
    });

    await publishReply();
    const acceptedResult = await publishDelta("accepted");
    if (acceptedResult.status === "error") throw acceptedResult.error;
    const accepted = acceptedResult.value;

    if (!adapter.stream) throw new Error("relay output stream was not started");
    adapter.stream.nextPushFailure = new Error("forced output push failure");
    const failedResult = await publishDelta(" rejected");
    if (failedResult.status === "error") throw failedResult.error;
    const failed = failedResult.value;

    expect(deliveries.find((delivery) => delivery.cursor === failed.cursor)).toMatchObject({
      disposition: "stop",
      contextHasCommit: false,
    });
    expect(accepted.cursor).not.toBe(failed.cursor);

    await bridge.stop();
  });

  it("tells the user once when an answer cannot be finished, and ends the relay", async () => {
    const { adapter, bridge, publishReply, publishDelta, publishOutput } = await startRelay(
      "discord:chan:finish_failure",
    );

    await publishReply();
    await publishDelta("partial");
    if (!adapter.stream) throw new Error("relay output stream was not started");
    adapter.stream.finishFailure = "forced finish failure";
    await publishOutput(lilacEventTypes.EvtAgentOutputResponseText, {
      finalText: "partial answer",
    });

    expect(adapter.sentTexts).toEqual([
      "This answer could not be posted in full. Ask me to send it again.",
    ]);
    expect(adapter.stream.aborted).toBe("failed");
    expect(adapter.typingStops).toBe(1);

    await bridge.stop();
  });

  it("lets a cancel end the retries of an answer, without a notice", async () => {
    const requestId = "discord:chan:cancel_while_finishing";
    const { bus, adapter, bridge, publishReply, publishDelta, publishFinal } =
      await startRelay(requestId);
    await publishReply();
    await publishDelta("partial");
    if (!adapter.stream) throw new Error("relay output stream was not started");
    const waiting = Promise.withResolvers<void>();
    const retries = Promise.withResolvers<void>();
    adapter.stream.finishFailure = "forced finish failure";
    adapter.stream.waitToFinish = () => {
      waiting.resolve();
      return retries.promise;
    };
    adapter.stream.onAbort = retries.resolve;

    const finished = publishFinal("partial answer");
    await waiting.promise;
    await bus.publish(lilacEventTypes.CmdRequestMessage, interruptRequest({ cancel: true }), {
      headers: discordHeaders(requestId),
    });
    await finished;

    expect(adapter.stream.aborted).toBe("cancel");
    expect(adapter.sentTexts).toEqual([]);
    expect(adapter.typingStops).toBe(1);
    await bridge.stop();
  });

  it("stops tail processing when a preview cannot be discarded", async () => {
    const deliveries: DeliveryObservation[] = [];
    const { adapter, bridge, publishReply, publishDelta, publishOutput } = await startRelay(
      "discord:chan:discard_failure",
      { onDelivery: (delivery) => deliveries.push(delivery) },
    );

    await publishReply();
    await publishDelta("preview");
    if (!adapter.stream) throw new Error("relay output stream was not started");
    adapter.stream.nextAbortFailure = new Error("forced abort failure");
    await publishOutput(lilacEventTypes.EvtAgentOutputTextReset, {
      text: "",
      discardPreview: true,
    });

    expect(deliveries.at(-1)).toMatchObject({ disposition: "stop", contextHasCommit: false });

    await bridge.stop();
  });

  it("finishes terminal relay cleanup before rethrowing the original Panic", async () => {
    const requestId = "discord:chan:terminal_cleanup_panic";
    const { adapter, bridge, publishReply, publishDelta, publishOutput } =
      await startRelay(requestId);

    await publishReply();
    await publishDelta("preview");
    if (!adapter.stream) throw new Error("relay output stream was not started");
    const panic = new Panic({ message: "forced abort invariant failure" });
    adapter.stream.nextAbortFailure = panic;

    await expect(
      publishOutput(lilacEventTypes.EvtAgentOutputResponseText, {
        finalText: "ignored",
        delivery: "skip",
      }),
    ).rejects.toBe(panic);

    expect(adapter.deletedMsgs.map((message) => message.messageId)).toEqual(["m_out_1"]);

    await bridge.stop();
  });

  it.each([
    [
      "skip",
      { finalText: "ignored", delivery: "skip" as const },
      { kind: "issue", issueNumber: 12 },
    ],
    ["empty output", { finalText: "" }, { kind: "issue", issueNumber: 12 }],
    ["finish", { finalText: "finished" }, { kind: "issue", issueNumber: 12 }],
    [
      "finish for a comment reaction",
      { finalText: "finished" },
      { kind: "comment", commentId: 55, issueNumber: 12 },
    ],
  ] satisfies ReadonlyArray<
    readonly [string, { finalText: string; delivery?: "skip" }, GithubAckState["target"]]
  >)("clears the GitHub acknowledgement on %s", async (terminal, response, target) => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const sessionId = `octo/relay-ack-${crypto.randomUUID()}#12`;
    const requestId = `github:${sessionId}:12`;
    setGithubAck(requestId, { target, reactionId: 42 });
    const { bus, adapter, bridge, publishReply, publishOutput } = await startRelay(requestId, {
      platform: "github",
      sessionId,
    });

    try {
      await publishReply();
      await publishOutput(lilacEventTypes.EvtAgentOutputResponseText, response);

      expect(adapter.stream?.finished).toBe(terminal.startsWith("finish"));
      expect(getGithubAck(requestId)).toBeUndefined();
    } finally {
      clearGithubAck(requestId);
      await bridge.stop();
      await bus.close();
      warning.mockRestore();
    }
  });

  it("logs a narrow GitHub acknowledgement failure and completes relay cleanup", async () => {
    const bus = createLilacBus(createInMemoryRawBus());
    const adapter = new FakeAdapter();
    const sessionId = `octo/relay-ack-failure-${crypto.randomUUID()}#12`;
    const requestId = `github:${sessionId}:12`;
    setGithubAck(requestId, {
      target: { kind: "issue", issueNumber: 12 },
      reactionId: 42,
    });
    const policy = createGithubRelayPolicy({
      acknowledgementApi: {
        deleteIssueReactionById: async () => {
          throw new Error("GitHub API unavailable");
        },
        deleteIssueCommentReactionById: async () => undefined,
      },
    });
    const bridge = await bridgeBusToAdapterImpl({
      adapter,
      blobStore: await defaultBlobStore(),
      bus,
      platform: "github",
      policy,
      subscriptionId: `github-ack-failure-${crypto.randomUUID()}`,
      idleTimeoutMs: 10_000,
      reportFatalError: (error) => {
        throw error;
      },
    });

    try {
      await bus.publish(
        lilacEventTypes.EvtRequestReply,
        {},
        {
          headers: {
            request_id: requestId,
            session_id: sessionId,
            request_client: "github",
          },
        },
      );
      await bus.publish(
        lilacEventTypes.EvtAgentOutputResponseText,
        { finalText: "finished" },
        { headers: { request_id: requestId } },
      );

      expect(adapter.stream?.finished).toBe(true);
      expect(getGithubAck(requestId)).toBeUndefined();
    } finally {
      clearGithubAck(requestId);
      await bridge.stop();
      await bus.close();
    }
  });

  it("suppresses stale GitHub final replies when a newer request exists", async () => {
    const sessionId = "octo/repo#12";
    const staleRequestId = `github:${sessionId}:old`;
    const latestRequestId = `github:${sessionId}:new`;
    setGithubLatestRequestForSession(sessionId, latestRequestId);
    setGithubAck(staleRequestId, {
      target: { kind: "issue", issueNumber: 12 },
      reactionId: 43,
    });

    const { bus, adapter, bridge, publishReply } = await startRelay(staleRequestId, {
      platform: "github",
      sessionId,
    });

    await publishReply();
    await bus.publish(
      lilacEventTypes.EvtAgentOutputResponseText,
      { finalText: "stale output" },
      {
        headers: {
          request_id: staleRequestId,
          session_id: sessionId,
          request_client: "github",
        },
      },
    );

    expect(adapter.streams[0]?.aborted).toBe("superseded");
    expect(adapter.streams[0]?.finished).toBe(false);
    expect(getGithubAck(staleRequestId)).toBeUndefined();

    await bridge.stop();
  });
});
