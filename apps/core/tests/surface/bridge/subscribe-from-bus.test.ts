import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import { Panic, Result } from "better-result";
import { Logger } from "@stanley2058/simple-module-logger";

import { AnswerStoreFailed } from "@stanley2058/lilac-request-delivery/answer-store";
import { createTestAnswers } from "../../../../../packages/request-delivery/tests/helpers/answer-store";
import { TemporaryTranscriptStore } from "../../../../../packages/transcript/tests/helpers/migrated-transcript-db";
import {
  adaptSurfaceOperationToRelay,
  bridgeBusToAdapter as bridgeBusToAdapterImpl,
  BusToAdapterEffectFailed,
  logIngressAcknowledgementCleanupFailure,
  mergeContinuationText,
} from "../../../src/surface/bridge/subscribe-from-bus";
import {
  SurfacePermissionDenied,
  SurfaceUnavailable,
} from "@stanley2058/lilac-surface-contracts/adapter";
import type {
  FindCardOptions,
  SurfaceOperationError,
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
  BlobAdapterFailure,
  BlobResolveTimeout,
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
  type RawBus,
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
  /** Set for an output like a Discord preview, whose end posts all of the text. */
  public postsWholeText = false;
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
  public waitToAbort: (() => Promise<void>) | null = null;
  public onEnd: (() => void) | null = null;
  public finishResult: SurfaceOutputResult | null = null;
  private created = false;

  constructor(
    private readonly onFirstPush?: () => void,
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
    this.onEnd?.();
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
    if (this.waitToAbort) await this.waitToAbort();
    this.aborted = reason;
    this.onAbort?.();
    if (reason !== "reanchor") this.onEnd?.();
    return Result.ok(undefined);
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
  /** What the chat shows of the sent messages. It outlives Core when another adapter takes it over. */
  public posted: Array<{
    readonly messageId: string;
    readonly text: string;
    key?: string;
    isUnseen?: boolean;
    /** From before the record of the message. */
    isOld?: boolean;
  }> = [];
  /** Why the chat takes no message. */
  public sendFailure: SurfaceOperationError | null = null;
  /** Why the chat does not let anyone search it. */
  public searchFailure: SurfaceOperationError | null = null;
  /** Why the chat does not show a message again. */
  public readFailure: SurfaceOperationError | null = null;
  /** The chat posts the next message, and its answer does not arrive. */
  public loseNextSendAnswer = false;
  public terminalPartTypes = new Set<SurfaceOutputPart["type"]>();
  public failNextStart = false;
  public postsWholeText = false;
  public nextStreamPushFailure: Error | null = null;
  private nextOutputMessageId = 1;
  private readonly ended = Promise.withResolvers<void>();

  /** Resolves when an output has posted the answer or given it up. */
  untilFinished(): Promise<void> {
    return this.ended.promise;
  }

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
    const s = new FakeOutputStream(
      () => {
        if (sessionRef.platform !== "discord") return;
        opts?.onMessageCreated?.({
          platform: "discord",
          channelId: sessionRef.channelId,
          messageId: outputMessageId,
        });
      },
      sessionRef.platform,
      this.terminalPartTypes,
    );
    s.postsWholeText = this.postsWholeText;
    s.onEnd = () => this.ended.resolve();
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
    opts?: SendOpts,
  ): Promise<SurfaceOperationResult<MsgRef>> {
    this.sentTexts.push(content.text);
    if (this.sendFailure) return Result.err(this.sendFailure);
    const key = opts?.cardKey;
    let message = this.posted.find((posted) => key !== undefined && posted.key === key);
    if (!message) {
      const messageId = `m_sent_${this.posted.length + 1}`;
      message = { messageId, text: content.text ?? "", key };
      this.posted.push(message);
    }
    if (this.loseNextSendAnswer) {
      this.loseNextSendAnswer = false;
      return Result.err(
        new SurfaceUnavailable({
          platform: sessionRef.platform,
          operation: "send-message",
          message: "the answer was lost",
        }),
      );
    }
    return Result.ok({ ...sessionRef, messageId: message.messageId } as MsgRef);
  }
  async findCard(sessionRef: SessionRef, { isCard }: FindCardOptions) {
    if (this.searchFailure) return Result.err(this.searchFailure);
    const found = this.posted.findLast(
      (message) =>
        !message.isUnseen && isCard({ ...message, actionIds: [], isDated: !message.isOld }),
    );
    return Result.ok(found ? ({ ...sessionRef, messageId: found.messageId } as MsgRef) : null);
  }
  async readMsg(msgRef: MsgRef): Promise<SurfaceOperationResult<SurfaceMessage | null>> {
    if (this.readFailure) return Result.err(this.readFailure);
    const found = this.posted.find(({ messageId }) => messageId === msgRef.messageId);
    if (!found) return Result.ok(null);
    const session: SessionRef = { platform: "discord", channelId: msgRef.channelId };
    return Result.ok({ ref: msgRef, session, userId: "bot", text: found.text, ts: 1 });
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
  sharedBlobStore = created.unwrap();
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
  const raw = createInMemoryRawBus(onDelivery, undefined, failStartForTopic);
  const requestEventDeliveries: Array<() => Promise<unknown>> = [];
  let handleRequestEvent: Parameters<RawBus["subscribe"]>[2] | undefined;
  let isOutputForgotten = false;
  const lostOutput = new Set<string>();
  const isForgotten = (topic: string) => isOutputForgotten && topic.startsWith("out.req.");
  const bus = createLilacBus({
    ...raw,
    fetch: async (topic, opts) =>
      isForgotten(topic)
        ? { messages: [] }
        : await raw.fetch(topic, opts).then(({ messages, ...rest }) => ({
            ...rest,
            messages: messages.filter(({ msg }) => !lostOutput.has(msg.id)),
          })),
    subscribe: (topic, opts, handler) => {
      if (isForgotten(topic)) {
        return raw.subscribe(topic, { ...opts, mode: "tail", offset: { type: "now" } }, handler);
      }
      if (topic.startsWith("out.req.")) {
        return raw.subscribe(topic, opts, async (message, context) =>
          lostOutput.has(message.id) ? { disposition: "commit" } : await handler(message, context),
        );
      }
      if (topic !== "evt.request") return raw.subscribe(topic, opts, handler);
      handleRequestEvent = handler;
      return raw.subscribe(topic, opts, (message, context) => {
        requestEventDeliveries.push(() => handleRequestEvent!(message, context));
        return handler(message, context);
      });
    },
  });
  const startBridge = (bridgeAdapter: FakeAdapter) =>
    bridgeBusToAdapter({
      adapter: bridgeAdapter,
      bus,
      platform,
      subscriptionId: "relay-test",
      idleTimeoutMs: 10_000,
      lateWriteLimitMs: 0,
      ...options,
    });
  const bridge = await startBridge(adapter);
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
    publishReply: (data: LilacDataForType<typeof lilacEventTypes.EvtRequestReply> = {}) =>
      bus.publish(lilacEventTypes.EvtRequestReply, data, { headers }),
    /** As Redis does a day after the last output. */
    forgetOutput: () => {
      isOutputForgotten = true;
    },
    /** As a Redis that restarts without its last writes. */
    loseOutput: (cursor: string) => lostOutput.add(cursor),
    /** Starts the bridge of a restarted Core, which gets the events that are delivered from now on. */
    startBridge,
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
  const upload = started.unwrap();
  (await upload.completion).unwrap();
  return upload.handle;
}

describe("mergeContinuationText", () => {
  it("drops only the longest replayed overlap", () => {
    expect(mergeContinuationText("hello wor", "world")).toBe("hello world");
    expect(mergeContinuationText("abab", "ababc")).toBe("ababc");
    expect(mergeContinuationText("aaab", "abaa")).toBe("aaabaa");
    expect(mergeContinuationText("first", "second")).toBe("first\n\nsecond");
    expect(mergeContinuationText("first\n", "second")).toBe("first\n\nsecond");
    expect(mergeContinuationText("", "next")).toBe("next");
    expect(mergeContinuationText("kept", "")).toBe("kept");
  });

  it("merges long repeated continuations at the longest overlap", () => {
    const replayed = "a".repeat(200_000);
    expect(mergeContinuationText(`${replayed}b`, replayed)).toBe(`${replayed}b\n\n${replayed}`);
    expect(mergeContinuationText(replayed, `${replayed.slice(1)}c`)).toBe(`${replayed}c`);
  });
});

describe("adaptSurfaceOperationToRelay", () => {
  it("names the surface error without exposing the provider message", () => {
    const failure = Result.try({
      try: () =>
        adaptSurfaceOperationToRelay(
          "push-output",
          Result.err(
            new SurfacePermissionDenied({
              platform: "discord",
              operation: "push-output",
              message: "forbidden secret=hidden",
            }),
          ),
        ),
      catch: (cause) => cause,
    });
    if (failure.isOk()) throw new Error("expected relay adaptation failure");

    expect(failure.error).toBeInstanceOf(BusToAdapterEffectFailed);
    expect(failure.error).toMatchObject({
      operation: "push-output",
      cause: { errorTag: "SurfacePermissionDenied" },
      message: "Surface relay operation 'push-output' failed (SurfacePermissionDenied)",
    });
    expect(JSON.stringify(failure.error)).not.toContain("secret=hidden");
  });
});

describe("bridgeBusToAdapter", () => {
  it("observes subscription rejection during shutdown without leaking a rejected promise", async () => {
    const raw = createInMemoryRawBus();
    const bus = createLilacBus({
      ...raw,
      subscribe: async (...input) => {
        const sub = await raw.subscribe(...input);
        if (input[0] !== "evt.request") return sub;
        return sub.map((value) => ({
          ...value,
          done: value.done.then(() => Promise.reject(new Error("disconnected"))),
        }));
      },
    });
    const bridge = await bridgeBusToAdapter({
      bus,
      platform: "discord",
      subscriptionId: "stopping",
      adapter: new FakeAdapter(),
    });
    using logged = spyOn(Logger.prototype, "error").mockImplementation(() => {});
    await bridge.stop();
    expect(JSON.stringify(logged.mock.calls)).toContain("event subscription rejected");
  });

  it("logs why the finished answer could not be linked to its transcript", async () => {
    let finished = false;
    const { transcriptStore } = recordingTranscriptStore({
      linkSurfaceMessagesToRequest: () => {
        if (finished) throw new Error("database is locked token=hidden");
      },
    });
    const { bridge, publishReply, publishDelta, publishFinal } = await startRelay(
      "discord:chan:msg_link_failure",
      { transcriptStore },
    );
    using logged = spyOn(Logger.prototype, "error").mockImplementation(() => {});
    await publishReply();
    await publishDelta("answer");
    finished = true;
    await publishFinal("answer");
    await bridge.stop();

    const output = JSON.stringify(logged.mock.calls);
    expect(output).toContain("failed to link transcript to surface messages");
    expect(output).toContain("database is locked token=<redacted>");
  });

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
    const unlinked: Array<Parameters<NonNullable<TranscriptStore["unlinkSurfaceMessage"]>>[0]> = [];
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

    expect(unlinked).toEqual([
      { requestId, platform: "discord", channelId: "chan", messageId: "m_out_1" },
    ]);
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

  it("adds a file once that Redis has stored twice", async () => {
    const requestId = `discord:chan:${crypto.randomUUID()}`;
    const { adapter, bridge, publishReply, publishOutput } = await startRelay(requestId, {
      subscriptionId: `repeated-file-${crypto.randomUUID()}`,
    });
    const file = async () => ({
      blob: await uploadTestBlob(new TextEncoder().encode("hi")),
      mimeType: "text/plain",
      filename: "result.txt",
    });
    const repeated = await file();

    await publishReply();
    await publishOutput(lilacEventTypes.EvtAgentOutputResponseBinary, repeated);
    await publishOutput(lilacEventTypes.EvtAgentOutputResponseBinary, repeated);
    await publishOutput(lilacEventTypes.EvtAgentOutputResponseBinary, await file());
    await publishOutput(lilacEventTypes.EvtAgentOutputResponseText, { finalText: "finished" });

    const added = adapter.stream?.parts.filter(({ type }) => type === "attachment.add");
    expect(added).toHaveLength(2);
    await bridge.stop();
  });

  it("fully verifies a generated blob before pushing a Discord attachment", async () => {
    const created = await createMemoryBlobStore();
    const blobStore = created.unwrap();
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
    const upload = uploadStarted.unwrap();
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

    const { adapter, bridge, publishReply, publishFinal, redeliverRequestEvent } =
      await startRelay(requestId);

    await publishReply();
    await publishReply();
    await publishFinal("done");
    await redeliverRequestEvent(0);

    expect(adapter.starts).toHaveLength(1);
    expect(adapter.lastStart).not.toBeNull();
    expect(adapter.stream?.finished).toBe(true);

    expect(adapter.typingStarts).toEqual([{ platform: "discord", channelId: "chan" }]);
    expect(adapter.typingStops).toBe(1);

    await bridge.stop();
  });

  describe("a request that an earlier version ran twice", () => {
    it("keeps the later answer when a restarted Core gets the first reply event again", async () => {
      using transcriptStore = new TemporaryTranscriptStore();
      const { bridge, publishReply, publishFinal, redeliverRequestEvent, startBridge } =
        await startRelay("discord:chan:restart_redelivered_reply", { transcriptStore });
      await bridge.stop();
      for (const messageId of ["m_answer_one", "m_answer_two"]) {
        const runAdapter = new FakeAdapter();
        const runBridge = await startBridge(runAdapter);
        await publishReply();
        const last: MsgRef = { platform: "discord", channelId: "chan", messageId };
        runAdapter.stream!.finishResult = { created: [last], last };
        await publishFinal(messageId);
        await runBridge.stop();
      }

      const restarted = new FakeAdapter();
      const restartedBridge = await startBridge(restarted);
      await redeliverRequestEvent(0);

      expect(restarted.starts.map(({ opts }) => opts?.resumeAt?.messageId)).toEqual([
        "m_answer_one",
      ]);
      expect(finishedAnswers(restarted)).toEqual(["m_answer_one"]);
      await restartedBridge.stop();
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
  });

  describe("an answer whose messages and end are stored", () => {
    const {
      EvtAgentOutputDeltaText,
      EvtAgentOutputResponseBinary,
      EvtAgentOutputResponseText,
      EvtAgentOutputTextReset,
    } = lilacEventTypes;
    const sessionId = "chan";
    afterEach(() => jest.useRealTimers());

    async function startStoredAnswer(
      requestId: string,
      {
        postsWholeText = false,
        ...options
      }: { postsWholeText?: boolean } & Pick<
        Partial<Parameters<typeof bridgeBusToAdapter>[0]>,
        "transcriptStore" | "blobStore" | "retryClock" | "lateWriteLimitMs" | "scheduleIdleTimeout"
      > = {},
    ) {
      const { answers, beginRun, setDelivery, database } = createTestAnswers();
      const begin = (delivery = "one") => beginRun({ requestId, sessionId, delivery, now: 1 });
      const { run, firstRun } = begin();
      setDelivery(requestId, "accepted");
      const adapter = new FakeAdapter();
      adapter.postsWholeText = postsWholeText;
      const relay = await startRelay(requestId, { answers, adapter, ...options });
      await relay.publishReply({ run, firstRun });
      return {
        ...relay,
        answers,
        database,
        begin,
        run,
        settledRun: () => answers.get(requestId).unwrap()?.settledRun,
        setDelivery,
        endRequest: () => setDelivery(requestId, "terminal", "completed"),
        /** Starts the bridge of a Core that comes after the request has ended. */
        restartEnded: async (outcome = "completed", restarted = new FakeAdapter()) => {
          setDelivery(requestId, "terminal", outcome);
          restarted.postsWholeText = postsWholeText;
          return { restarted, restartedBridge: await relay.startBridge(restarted) };
        },
        /** Text of the run, with full headers, as the runner publishes it while no relay reads. */
        publishUnread: (finalText: string) =>
          relay.bus.publish(
            EvtAgentOutputResponseText,
            { run, finalText },
            { headers: discordHeaders(requestId) },
          ),
      };
    }

    it.each([-1, 0, 1])(
      "stops repair at the delivery deadline plus %d ms across restart and redelivery",
      async (offset) => {
        jest.useFakeTimers();
        const requestId = "discord:chan:repair_budget";
        const answer = await startStoredAnswer(requestId);
        await answer.bridge.stop();
        await answer.publishUnread("Done.");
        answer.setDelivery(
          requestId,
          "terminal",
          "completed",
          "one",
          Date.now() - 86_400_000 - offset,
        );
        const next = new FakeAdapter();
        const restarted = await answer.startBridge(next);
        await answer.redeliverRequestEvent(0);
        if (offset < 0) await next.untilFinished();
        await restarted.stop();
        expect(answer.settledRun()).toBe(1);
        expect(next.starts).toHaveLength(offset < 0 ? 1 : 0);
        expect(next.sentTexts).toEqual([]);
        const notices = answer.answers.pendingDisruptions(sessionId).unwrap();
        expect(notices).toHaveLength(1);
        expect(notices[0]?.text).toContain(requestId);
        expect(notices[0]?.text).toContain(offset < 0 ? "verification" : "Automatic repair");
      },
    );

    it.each(["a live reply", "a redelivered reply", "a live reply after a clock rollback"])(
      "stops %s at the owning delivery deadline while a late Cancel is pending",
      async (when) => {
        jest.useFakeTimers();
        const requestId = "discord:chan:pending_cancel";
        const answer = await startStoredAnswer(requestId);
        if (when === "a live reply after a clock rollback") jest.setSystemTime(Date.now() - 1_000);
        const terminalAt = Date.now();
        answer.endRequest();
        answer.database.run(
          "INSERT INTO request_delivery_records VALUES ('cancel', ?, 'accepted', ?, NULL, NULL)",
          [requestId, terminalAt + 1],
        );
        expect(answer.answers.get(requestId).unwrap()).toMatchObject({ terminalAt, ended: false });
        jest.setSystemTime(terminalAt + 86_400_000 - 1);
        let { bridge, adapter } = answer;
        if (when === "a redelivered reply") {
          await bridge.stop();
          adapter = new FakeAdapter();
          bridge = await answer.startBridge(adapter);
          await answer.redeliverRequestEvent(0);
        }
        const guard = adapter.lastStart?.opts?.mayStillWrite;
        expect(guard?.()).toBe(true);
        jest.setSystemTime(terminalAt + 86_400_000);
        expect(guard?.()).toBe(false);
        await bridge.stop();
        expect(answer.settledRun()).toBe(answer.run);
      },
    );

    it("stops a live relay after suspension without changing its last message", async () => {
      jest.useFakeTimers();
      const requestId = "discord:chan:live_suspension";
      const answer = await startStoredAnswer(requestId);
      const { adapter, run } = answer;
      await answer.publishOutput(EvtAgentOutputDeltaText, { run, delta: "Before." });
      answer.endRequest();
      jest.setSystemTime(Date.now() + 86_400_000);
      await answer.publishOutput(EvtAgentOutputDeltaText, { run, delta: "After." });
      await answer.bridge.stop();
      expect(adapter.stream!.parts).toEqual([{ type: "text.delta", delta: "Before." }]);
      expect(adapter.stream!.aborted).toBeUndefined();
      expect(answer.settledRun()).toBe(run);
    });

    it("stops a live output and skipped preview cleanup when its abort outlasts repair", async () => {
      jest.useFakeTimers();
      const answer = await startStoredAnswer("discord:chan:suspended_abort");
      const { adapter, run, publishOutput } = answer;
      await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Draft" });
      const mayStillWrite = adapter.lastStart!.opts!.mayStillWrite;
      answer.endRequest();
      adapter.stream!.waitToAbort = async () => {
        jest.setSystemTime(Date.now() + 86_400_000);
      };
      await publishOutput(EvtAgentOutputResponseText, { run, finalText: "", delivery: "skip" });
      await answer.bridge.stop();
      expect(adapter.deletedMsgs).toEqual([]);
      expect(mayStillWrite?.()).toBe(false);
      expect(answer.settledRun()).toBe(run);
    });

    it("posts all of a steered answer under the steer when the output shows a preview", async () => {
      const { adapter, bridge, run, publishOutput, publishReanchor } = await startStoredAnswer(
        "discord:chan:steered_preview",
        { postsWholeText: true },
      );
      await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Before" });
      await publishOutput(EvtAgentOutputResponseBinary, {
        blob: await uploadTestBlob(new TextEncoder().encode("file")),
        mimeType: "text/plain",
        filename: "file.txt",
      });
      await publishReanchor();
      await publishOutput(EvtAgentOutputDeltaText, { run, delta: " and after" });
      await publishOutput(EvtAgentOutputResponseText, { run, finalText: "Before and after" });

      expect(adapter.streams).toHaveLength(2);
      expect(adapter.streams[0]!.aborted).toBe("reanchor");
      expect(adapter.deletedMsgs).toEqual([]);
      expect(adapter.streams[1]!.parts[0]).toMatchObject({ type: "text.set", text: "Before" });
      expect(adapter.streams[1]!.parts.map(({ type }) => type)).toContain("attachment.add");
      expect(finishedAnswers(adapter)).toEqual(["Before and after"]);
      await bridge.stop();
    });

    it("posts the end that a crash has left, once", async () => {
      const answer = await startStoredAnswer("discord:chan:unsettled");
      await answer.bridge.stop();
      await answer.publishUnread("Done.");
      expect(answer.settledRun()).toBe(0);

      const { restarted, restartedBridge } = await answer.restartEnded();
      await restarted.untilFinished();
      await restartedBridge.stop();

      expect(finishedAnswers(restarted)).toEqual(["Done."]);
      expect(restarted.starts[0]!.opts?.withoutPreview).toBe(true);
      expect(answer.settledRun()).toBe(1);

      const { restarted: later, restartedBridge: laterBridge } = await answer.restartEnded();
      await answer.redeliverRequestEvent(0);
      expect(later.starts).toEqual([]);
      await laterBridge.stop();
    });

    it.each<{ left: string; part?: string; lateWriteLimitMs?: number; settledRun: number }>([
      { left: "a preview", part: "preview:0:0", settledRun: 0 },
      { left: "a final reply", part: "final:0", settledRun: 0 },
      { left: "nothing that is recorded", settledRun: 0 },
      { left: "a preview long ago", part: "preview:0:0", lateWriteLimitMs: 0, settledRun: 1 },
    ])("comes back to an answer that left $left, for late writes", async (row) => {
      const { part, lateWriteLimitMs, settledRun } = row;
      const options = { postsWholeText: true, lateWriteLimitMs };
      const answer = await startStoredAnswer("discord:chan:late_write", options);
      const ref: MsgRef = { platform: "discord", channelId: sessionId, messageId: "m_1" };
      if (part) answer.adapter.lastStart!.opts!.messages!.adopt(part, ref);
      await answer.bridge.stop();

      const { restarted, restartedBridge } = await answer.restartEnded("cancelled");
      await restarted.untilFinished();
      await restartedBridge.stop();

      expect(restarted.stream!.aborted).toBe("cancel");
      expect(answer.settledRun()).toBe(settledRun);
    });

    it("keeps a posted reply when it reads again that the run took back its first text", async () => {
      const requestId = "discord:chan:taken_back";
      const answer = await startStoredAnswer(requestId, { postsWholeText: true });
      const ref: MsgRef = { platform: "discord", channelId: sessionId, messageId: "m_1" };
      answer.adapter.lastStart!.opts!.messages!.adopt("final:0", ref);
      await answer.bridge.stop();
      await answer.bus.publish(
        lilacEventTypes.EvtAgentOutputTextReset,
        { run: answer.run, text: "", discardPreview: true },
        { headers: discordHeaders(requestId) },
      );
      await answer.publishUnread("Done.");

      const { restarted, restartedBridge } = await answer.restartEnded();
      await restarted.untilFinished();
      await restartedBridge.stop();

      expect(finishedAnswers(restarted)).toEqual(["Done."]);
      expect(restarted.lastStart!.opts!.messages!.find("final:0")?.ref).toEqual(ref);
    });

    it("comes back when an abort did not reach all messages", async () => {
      const answer = await startStoredAnswer("discord:chan:failed_abort");
      answer.adapter.stream!.nextAbortFailure = new Error("Discord is down");
      const { run, publishOutput } = answer;
      await publishOutput(EvtAgentOutputResponseText, { run, finalText: "", delivery: "skip" });
      await answer.bridge.stop();
      expect(answer.settledRun()).toBe(0);
    });

    it.each(["the end of the request again", "no output in time"])(
      "keeps an answer open for a late edit after it hears %s",
      async (heard) => {
        const lateEditLimitMs = 75_000;
        const requestId = "discord:chan:late_edit";
        const timeouts: Array<() => void> = [];
        const answer = await startStoredAnswer(requestId, {
          scheduleIdleTimeout: (callback) => {
            timeouts.push(callback);
            return () => {};
          },
        });
        const { adapter, bus, run } = answer;
        const lookAgain = async (delayMs: number) => {
          const ended = Promise.withResolvers<void>();
          const startOutput = adapter.startOutput.bind(adapter);
          using _started = spyOn(adapter, "startOutput").mockImplementation(async (...input) => {
            const started = await startOutput(...input);
            adapter.stream!.onEnd = ended.resolve;
            return started;
          });
          jest.advanceTimersByTime(delayMs);
          await ended.promise;
          for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
        };
        jest.useFakeTimers();
        // Discord has not answered an edit, and can still apply it.
        adapter.lastStart!.opts!.messages!.recheckIn(lateEditLimitMs);
        answer.endRequest();
        if (heard === "no output in time") {
          timeouts.at(-1)!();
          await adapter.untilFinished();
          for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
          await answer.publishUnread("Done.");
        } else {
          await answer.publishOutput(EvtAgentOutputResponseText, { run, finalText: "Done." });
          await bus.publish(
            lilacEventTypes.EvtRequestLifecycleChanged,
            { state: "resolved" },
            { headers: discordHeaders(requestId) },
          );
        }

        await lookAgain(5_000);
        expect(finishedAnswers(adapter).at(-1)).toBe("Done.");
        expect(answer.settledRun()).toBe(0);

        await lookAgain(lateEditLimitMs);
        expect(finishedAnswers(adapter).at(-1)).toBe("Done.");
        expect(answer.settledRun()).toBe(1);
        jest.useRealTimers();
        await answer.bridge.stop();
      },
    );

    it.each(["completed", "cancelled"])(
      "repeats a %s answer that it comes back to after its output has expired",
      async (outcome) => {
        const requestId = "discord:chan:expired";
        const blobStore = await defaultBlobStore();
        const answer = await startStoredAnswer(requestId, { blobStore });
        const { adapter, answers, run, publishOutput } = answer;
        const blob = await uploadTestBlob(new TextEncoder().encode("file"));
        await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Above." });
        await answer.publishReanchor();
        await publishOutput(EvtAgentOutputDeltaText, { run, delta: " Below." });
        await publishOutput(EvtAgentOutputResponseBinary, {
          blob,
          mimeType: "text/plain",
          filename: "file.txt",
        });
        const cancels = outcome === "cancelled";
        if (cancels) answers.cancel(requestId).unwrap();
        answer.endRequest();
        jest.useFakeTimers();
        // An edit of the answer can still arrive.
        adapter.lastStart!.opts!.messages!.recheckIn(0);
        await publishOutput(EvtAgentOutputResponseText, { run, finalText: "Above. Below." });
        const shown = adapter.streams.map(({ parts }) =>
          // A cancelled answer ends with what it has.
          parts.filter(({ type }) => !cancels || type !== "text.set"),
        );
        expect(shown).toHaveLength(2);

        answer.forgetOutput();
        using _expired = spyOn(blobStore, "open").mockImplementation(async () => {
          throw new Error("The blob is gone");
        });
        const continued = Promise.withResolvers<void>();
        const startOutput = adapter.startOutput.bind(adapter);
        using _started = spyOn(adapter, "startOutput").mockImplementation(async (...input) => {
          const started = await startOutput(...input);
          if (adapter.streams.length === 4) adapter.stream!.onEnd = continued.resolve;
          return started;
        });
        jest.advanceTimersByTime(60_000);
        jest.useRealTimers();
        await continued.promise;
        await answer.bridge.stop();

        expect(adapter.streams.slice(2).map(({ parts }) => parts)).toEqual(shown);
        expect(adapter.streams[3]!.aborted).toBe(cancels ? "cancel" : undefined);
        expect(adapter.sentTexts).toEqual([]);
        expect(answer.settledRun()).toBe(1);
      },
    );

    it("ends an answer whose output stopped before the end of its run", async () => {
      jest.useFakeTimers();
      const timeouts: Array<() => void> = [];
      const answer = await startStoredAnswer("discord:chan:idle", {
        scheduleIdleTimeout: (callback) => {
          timeouts.push(callback);
          return () => {};
        },
      });
      const { adapter } = answer;
      answer.endRequest();
      // The bridge also comes back to all that was left when it started.
      jest.advanceTimersByTime(60_000);
      timeouts.at(-1)!();
      await adapter.untilFinished();
      expect(adapter.stream!.aborted).toBe("timeout");
      for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();

      const startOutput = adapter.startOutput.bind(adapter);
      const continued = Promise.withResolvers<void>();
      using _started = spyOn(adapter, "startOutput").mockImplementation((...input) => {
        continued.resolve();
        return startOutput(...input);
      });
      jest.advanceTimersByTime(60_000);
      jest.useRealTimers();
      await continued.promise;
      await answer.bridge.stop();
      expect(adapter.stream!.aborted).toBe("failed");
    });

    describe("after Redis has lost the end of an answer", () => {
      const storedAnswer = (updatedTs: number, finalText = "Above. Below.", other = false) =>
        recordingTranscriptStore({
          getRequestTranscript: ({ requestId }) =>
            Result.ok({
              requestId: other ? "discord:chan:other" : requestId,
              sessionId,
              requestClient: "discord",
              createdTs: updatedTs,
              updatedTs,
              messages: [],
              finalText,
            }),
        }).transcriptStore;
      const lostEnds = [
        { stored: "the answer", transcriptStore: storedAnswer(2), outcome: "completed" },
        { stored: "an answer before it", transcriptStore: storedAnswer(0), outcome: "completed" },
        { stored: "a run that failed", transcriptStore: storedAnswer(2), outcome: "failed" },
        { stored: "nothing", transcriptStore: undefined, outcome: "completed" },
      ];
      const expectEnd = (adapter: FakeAdapter, stored: string) => {
        const isWhole = stored === "the answer";
        expect(finishedAnswers(adapter)).toEqual(isWhole ? ["Above. Below."] : []);
        expect(adapter.stream!.aborted).toBe(isWhole ? undefined : "failed");
        expect(adapter.sentTexts).toHaveLength(isWhole ? 0 : 1);
      };
      const passMinute = async () => {
        jest.advanceTimersByTime(60_000);
        for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
      };

      it.each([
        { which: "the same delivery", updatedTs: 0, shown: "Above. Below.", keep: true },
        {
          which: "the third run saved before terminalization",
          updatedTs: -1,
          shown: "Above. Below.",
          keep: true,
          repeated: true,
        },
        {
          which: "an earlier delivery of the request",
          updatedTs: -1,
          shown: "Above. Below.",
          keep: false,
          reused: true,
        },
        {
          which: "a transcript saved after the delivery ended",
          updatedTs: 0,
          terminalAt: -1,
          shown: "Above. Below.",
          keep: false,
        },
        {
          which: "a transcript for another request from the original clock",
          updatedTs: 2,
          other: true,
          shown: "Above. Below.",
          keep: false,
        },
        {
          which: "another request",
          updatedTs: 0,
          shown: "Above. Below.",
          keep: false,
          other: true,
        },
        { which: "a missing ending", updatedTs: 0, shown: "Above.", keep: false },
      ])("after the clock moves back, compares but never replays $which", async (row) => {
        jest.useFakeTimers();
        jest.setSystemTime(2);
        const requestId = "discord:chan:clock_back";
        const transcriptStore = storedAnswer(row.updatedTs, "Above. Below.", row.other);
        const answer = await startStoredAnswer(requestId, { transcriptStore, lateWriteLimitMs: 0 });
        const delivery = row.reused ? "two" : "one";
        if (row.reused) expect(answer.begin(delivery)).toEqual({ run: 2, firstRun: 2 });
        if (row.repeated) {
          answer.begin();
          expect(answer.begin()).toEqual({ run: 3, firstRun: 1 });
        }
        const messageId = "visible";
        answer.adapter.lastStart!.opts!.messages!.adopt("text:0:0", {
          platform: "discord",
          channelId: sessionId,
          messageId,
        });
        await answer.bridge.stop();
        answer.setDelivery(requestId, "terminal", "completed", delivery, row.terminalAt ?? 0);
        const restarted = new FakeAdapter();
        restarted.posted.push({ messageId, text: row.shown });
        const restartedBridge = await answer.startBridge(restarted);
        await passMinute();
        await restartedBridge.stop();
        expect(finishedAnswers(restarted)).toEqual([]);
        expect(restarted.sentTexts).toHaveLength(row.keep ? 0 : 1);
        expect(restarted.stream!.aborted).toBe(row.keep ? "skip" : "failed");
        expect(answer.settledRun()).toBe(row.repeated ? 3 : row.reused ? 2 : 1);
      });

      it("replays a fresh answer saved before the clock rolled back at terminalization", async () => {
        jest.useFakeTimers();
        jest.setSystemTime(2);
        const requestId = "discord:chan:clock_back_after_save";
        const answer = await startStoredAnswer(requestId, { transcriptStore: storedAnswer(2) });
        const messageId = "visible";
        answer.adapter.lastStart!.opts!.messages!.adopt("text:0:0", {
          platform: "discord",
          channelId: sessionId,
          messageId,
        });
        await answer.bridge.stop();
        jest.setSystemTime(0);
        answer.endRequest();
        const restarted = new FakeAdapter();
        restarted.posted.push({ messageId, text: "Above." });
        const restartedBridge = await answer.startBridge(restarted);
        await passMinute();
        await restartedBridge.stop();

        expect(finishedAnswers(restarted)).toEqual(["Above. Below."]);
        expect(restarted.sentTexts).toEqual([]);
        expect(answer.settledRun()).toBe(1);
      });

      it.each(lostEnds)("a waiting relay ends it with $stored in the store", async (row) => {
        jest.useFakeTimers();
        const requestId = "discord:chan:lost_end";
        const answer = await startStoredAnswer(requestId, {
          transcriptStore: row.transcriptStore,
          scheduleIdleTimeout: () => () => {},
        });
        const { adapter, run } = answer;
        await answer.publishOutput(EvtAgentOutputDeltaText, { run, delta: "Above." });
        for (let minute = 0; minute < 5; minute += 1) await passMinute();
        expect(adapter.streams).toHaveLength(1);
        expect(adapter.stream!.aborted).toBeUndefined();

        answer.setDelivery(requestId, "terminal", row.outcome);
        // The last look was a moment ago, so this comes shortly before the next one.
        jest.advanceTimersByTime(50_000);
        await answer.publishOutput(EvtAgentOutputDeltaText, { run, delta: " Bel" });
        await passMinute();
        expect(adapter.stream!.aborted).toBeUndefined();
        for (let minute = 0; minute < 2; minute += 1) await passMinute();
        jest.useRealTimers();
        await answer.bridge.stop();

        expect(adapter.streams[0]!.aborted).toBe("timeout");
        expectEnd(adapter, row.stored);
        expect(answer.settledRun()).toBe(1);
      });

      it.each(lostEnds)("the next Core ends it with $stored in the store", async (row) => {
        const { transcriptStore, outcome, stored } = row;
        const answer = await startStoredAnswer("discord:chan:lost_end_start", { transcriptStore });
        await answer.bridge.stop();

        const settled = Promise.withResolvers<void>();
        const settle = answer.answers.settle.bind(answer.answers);
        using _settled = spyOn(answer.answers, "settle").mockImplementation((input) => {
          settled.resolve();
          return settle(input);
        });
        const { restarted, restartedBridge } = await answer.restartEnded(outcome);
        await settled.promise;
        await restartedBridge.stop();

        expectEnd(restarted, stored);
        expect(answer.settledRun()).toBe(1);
      });

      it.each([
        { came: "after the run completed", outcome: "completed", stored: true, end: undefined },
        {
          came: "after it, with no stored text",
          outcome: "completed",
          stored: false,
          end: "failed",
        },
        { came: "before the run completed", outcome: "cancelled", stored: true, end: "cancel" },
      ])("the next Core ends it after a cancel that came $came", async (row) => {
        const requestId = `discord:chan:lost_end_${row.end}`;
        const transcriptStore = row.stored ? storedAnswer(2) : undefined;
        const answer = await startStoredAnswer(requestId, { transcriptStore });
        await answer.bridge.stop();
        answer.setDelivery(requestId, "terminal", row.outcome);
        answer.answers.cancel(requestId).unwrap();

        const settled = Promise.withResolvers<void>();
        const settle = answer.answers.settle.bind(answer.answers);
        using _settled = spyOn(answer.answers, "settle").mockImplementation((input) => {
          settled.resolve();
          return settle(input);
        });
        const { restarted, restartedBridge } = await answer.restartEnded(row.outcome);
        await settled.promise;
        await restartedBridge.stop();

        expect(finishedAnswers(restarted)).toEqual(row.end ? [] : ["Above. Below."]);
        expect(restarted.stream!.aborted).toBe(row.end);
        expect(answer.settledRun()).toBe(1);
      });

      describe("and the run has failed", () => {
        const end = "Error: The model is\n\noverloaded.";
        /** The next Core finds these messages of the answer, and nothing else than the stored end of the run. */
        const restartFailed = async (
          requestId: string,
          messages: Readonly<Record<string, string>>,
          options: { readFailure?: SurfaceOperationError; lateCancel?: boolean } = {},
        ) => {
          const answer = await startStoredAnswer(requestId, {
            transcriptStore: storedAnswer(2, end),
            lateWriteLimitMs: 0,
          });
          const restarted = new FakeAdapter();
          for (const [part, text] of Object.entries(messages)) {
            const messageId = `m_${part}`;
            const ref: MsgRef = { platform: "discord", channelId: sessionId, messageId };
            answer.adapter.lastStart!.opts!.messages!.adopt(part, ref);
            restarted.posted.push({ messageId, text });
          }
          await answer.bridge.stop();
          if (options.lateCancel) answer.answers.cancel(requestId).unwrap();
          restarted.readFailure = options.readFailure ?? null;
          jest.useFakeTimers();
          const { restartedBridge } = await answer.restartEnded("failed", restarted);
          await passMinute();
          const firstSettledRun = answer.settledRun();
          restarted.readFailure = null;
          await passMinute();
          jest.useRealTimers();
          await restartedBridge.stop();
          const settledRuns = [firstSettledRun, answer.settledRun()];
          const messagesLeft = restarted.lastStart!.opts!.messages!;
          return { settledRuns, restarted, parts: messagesLeft.list().map(({ part }) => part) };
        };

        it.each<{ shown: string; messages: Record<string, string> }>([
          { shown: "the end", messages: { "text:0:0": end } },
          {
            shown: "the end followed by a stale Discord status",
            messages: { "text:0:0": end + " ⚪" },
          },
          {
            shown: "the end in two messages below other text",
            messages: {
              "final:0": "I look at it. Error: The model is",
              "final:1": "overloaded.",
              "notice:0": "A file is missing.",
            },
          },
        ])("adds nothing when the chat shows $shown", async ({ shown, messages }) => {
          const requestId = `discord:chan:failed_${Object.keys(messages).length}`;
          const { restarted, settledRuns } = await restartFailed(requestId, messages);
          expect({ shown, sent: restarted.sentTexts }).toEqual({ shown, sent: [] });
          expect(restarted.stream!.aborted).toBe("skip");
          expect(settledRuns).toEqual([1, 1]);
        });

        it("leaves a visible failure alone after a late cancel", async () => {
          const { restarted, settledRuns } = await restartFailed(
            "discord:chan:failed_late_cancel",
            { "text:0:0": end },
            { lateCancel: true },
          );
          expect(restarted.stream?.aborted).toBe("skip");
          expect(restarted.sentTexts).toEqual([]);
          expect(settledRuns).toEqual([1, 1]);
        });

        it("says that the rest is lost when the old output shortens the message in the end", async () => {
          const startOutput = FakeAdapter.prototype.startOutput;
          using _started = spyOn(FakeAdapter.prototype, "startOutput").mockImplementation(
            async function (this: FakeAdapter, ...input) {
              const started = await startOutput.apply(this, input);
              this.stream!.onAbort = () => {
                this.posted = this.posted.map((shown) => ({ ...shown, text: "I look at it." }));
              };
              return started;
            },
          );
          const messages = { "text:0:0": end };
          const { restarted } = await restartFailed("discord:chan:failed_shortened", messages);
          expect(restarted.sentTexts).toHaveLength(1);
        });

        it("drops the preview that is left beside the whole answer", async () => {
          const messages = { "preview:0:0": "I look", "final:0": end };
          const { restarted, parts } = await restartFailed("discord:chan:failed_both", messages);
          expect(restarted.sentTexts).toEqual([]);
          expect(parts).toEqual([null, "final:0"]);
        });

        it.each<{ shown: string; messages: Record<string, string> }>([
          { shown: "only the text above", messages: { "text:0:0": "I look at it." } },
          { shown: "a part of the end", messages: { "text:0:0": "Error: The model is" } },
          {
            shown: "part of the end as it streams",
            messages: { "text:0:0": "Error: The model is ⚪" },
          },
          { shown: "the end in a preview", messages: { "preview:0:0": end } },
        ])("says that the rest is lost when the chat shows $shown", async ({ shown, messages }) => {
          const requestId = `discord:chan:failed_cut_${shown.replaceAll(" ", "_")}`;
          const { restarted } = await restartFailed(requestId, messages);
          expect(restarted.stream!.aborted).toBe("failed");
          expect(restarted.sentTexts).toHaveLength(1);
        });

        const failure = {
          platform: "discord",
          operation: "read-message",
          message: "forced",
        } as const;
        it.each([
          { error: new SurfaceUnavailable(failure), sent: 0, settled: [0, 1] },
          { error: new SurfacePermissionDenied(failure), sent: 1, settled: [1, 1] },
        ])("handles $error._tag when it reads the chat", async ({ error, sent, settled }) => {
          const requestId = `discord:chan:failed_unread_${sent}`;
          const shown = { "text:0:0": end };
          const { restarted, settledRuns } = await restartFailed(requestId, shown, {
            readFailure: error,
          });
          expect(restarted.sentTexts).toHaveLength(sent);
          expect(settledRuns).toEqual([...settled]);
        });
      });

      describe("and the chat has the notice of it, which Core has not heard", () => {
        const loseNotice = async (requestId: string) => {
          const answer = await startStoredAnswer(requestId);
          const { adapter, bridge, run } = answer;
          adapter.stream!.nextPushFailure = new Error("forced push failure");
          adapter.loseNextSendAnswer = true;
          await answer.publishOutput(EvtAgentOutputDeltaText, { run, delta: "Above." });
          await bridge.stop();
          expect(adapter.posted).toHaveLength(1);
          return answer;
        };
        const settledAgain = (answer: Awaited<ReturnType<typeof startStoredAnswer>>) => {
          const settled = Promise.withResolvers<void>();
          const settle = answer.answers.settle.bind(answer.answers);
          const spy = spyOn(answer.answers, "settle").mockImplementation((input) => {
            settled.resolve();
            return settle(input);
          });
          return { untilSettled: settled.promise, [Symbol.dispose]: () => spy.mockRestore() };
        };
        /** Starts the next Core on the same chat, and returns it when the answer is settled. */
        const restartOn = async (
          answer: Awaited<ReturnType<typeof startStoredAnswer>>,
          searchFailure: SurfaceOperationError | null = null,
        ) => {
          using settling = settledAgain(answer);
          const next = new FakeAdapter();
          next.posted = answer.adapter.posted;
          next.searchFailure = searchFailure;
          const { restartedBridge } = await answer.restartEnded("completed", next);
          await settling.untilSettled;
          await restartedBridge.stop();
          return next;
        };
        const noticesOf = ({ posted }: FakeAdapter) => posted.map(({ messageId }) => messageId);

        it.each([
          { chat: "has forgotten its key", change: { key: undefined } },
          { chat: "shows it only later", change: { isUnseen: true } },
        ])("the next Core posts no second one when the chat $chat", async ({ chat, change }) => {
          const answer = await loseNotice(`discord:chan:unheard_${chat.replaceAll(" ", "_")}`);
          Object.assign(answer.adapter.posted[0]!, change);

          const restarted = await restartOn(answer);
          expect(restarted.stream!.aborted).toBe("failed");
          expect(noticesOf(restarted)).toEqual(["m_sent_1"]);
        });

        it("the next Core does not take an older one for it", async () => {
          const answer = await loseNotice("discord:chan:unheard_notice_after_an_old_one");
          const notice = answer.adapter.posted[0]!;
          answer.adapter.posted = [{ ...notice, messageId: "m_old", key: "old", isOld: true }];
          expect(noticesOf(await restartOn(answer))).toEqual(["m_old", "m_sent_2"]);
        });

        it("the next Core does not take the one of another request for it", async () => {
          const answer = await loseNotice("discord:chan:unheard_notice_of_two");
          const notice = answer.adapter.posted[0]!;
          answer.adapter.posted = [{ ...notice, messageId: "m_other", key: "other" }];
          const other = "discord:chan:other_notice";
          const run = {
            platform: "discord",
            requestDeliveryId: "one",
            recovers: false,
            resumes: false,
          };
          answer.answers.beginRun({ requestId: other, sessionId, now: 1, ...run }).unwrap();
          const record = { key: "other", part: "failure", createdAt: 1, messageId: "m_other" };
          answer.answers.saveMessage(other, record).unwrap();

          expect(noticesOf(await restartOn(answer))).toEqual(["m_other", "m_sent_2"]);
        });

        it("leaves the reply to the continuation while the notice lookup is unavailable", async () => {
          const answer = await loseNotice("discord:chan:lookup_unavailable");
          const next = new FakeAdapter();
          next.posted = answer.adapter.posted;
          next.searchFailure = new SurfaceUnavailable({
            platform: "discord",
            operation: "list-messages",
            message: "unavailable",
          });
          const restarted = await answer.startBridge(next);
          expect(await answer.redeliverRequestEvent(0)).toMatchObject({ disposition: "commit" });
          expect(next.starts).toEqual([]);
          next.searchFailure = null;
          using refused = spyOn(answer.answers, "requestOfMessage").mockImplementationOnce(() =>
            Result.err(new AnswerStoreFailed({ code: "SQLITE_IOERR_READ", message: "disk" })),
          );
          expect(await answer.redeliverRequestEvent(0)).toMatchObject({ disposition: "commit" });
          expect(refused).toHaveBeenCalled();
          expect(next.starts).toEqual([]);
          await answer.redeliverRequestEvent(0);
          expect(next.starts).toHaveLength(1);
          expect(noticesOf(next)).toEqual(["m_sent_1"]);
          await restarted.stop();
        });

        it("the next Core goes on when it may not search the chat", async () => {
          const answer = await loseNotice("discord:chan:unheard_notice_hidden");
          const refused = new SurfacePermissionDenied({
            platform: "discord",
            operation: "list-messages",
            message: "Missing Access",
          });
          expect(noticesOf(await restartOn(answer, refused))).toEqual(["m_sent_1"]);
        });

        it("no record of it stays when the chat refuses it", async () => {
          const requestId = "discord:chan:refused_notice";
          const { adapter, answers, bridge, run, publishOutput } =
            await startStoredAnswer(requestId);
          adapter.sendFailure = new SurfacePermissionDenied({
            platform: "discord",
            operation: "send-message",
            message: "Missing Access",
          });
          adapter.stream!.nextPushFailure = new Error("forced push failure");
          await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Above." });
          await bridge.stop();

          expect(adapter.sentTexts).toHaveLength(1);
          expect(answers.get(requestId).unwrap()?.messages).toEqual([]);
        });

        it("the next Core can still post the answer, and then needs none", async () => {
          const answer = await loseNotice("discord:chan:unneeded_notice");
          answer.adapter.posted = [];
          await answer.publishUnread("Above. Below.");

          const restarted = await restartOn(answer);
          expect(finishedAnswers(restarted)).toEqual(["Above. Below."]);
          expect(noticesOf(restarted)).toEqual([]);
          expect(answer.settledRun()).toBe(1);
        });
      });

      it("the next Core keeps files that only the chat knows", async () => {
        const transcriptStore = storedAnswer(2);
        const answer = await startStoredAnswer("discord:chan:lost_files", { transcriptStore });
        await answer.bridge.stop();

        const { restarted, restartedBridge } = await answer.restartEnded();
        await restarted.untilFinished();
        await restartedBridge.stop();

        expectEnd(restarted, "the answer");
        expect(restarted.lastStart!.opts!.mayLackFiles).toBe(true);
      });

      it("the next Core keeps the files of an answer without a text", async () => {
        const requestId = "discord:chan:lost_only_files";
        const transcriptStore = storedAnswer(2, "");
        const answer = await startStoredAnswer(requestId, { transcriptStore });
        await answer.bridge.stop();
        for (const part of ["final:0", "preview:0:0"]) {
          const message = { key: part, part, messageId: `m_${part}`, createdAt: 1 };
          answer.answers.saveMessage(requestId, message).unwrap();
        }

        const { restarted, restartedBridge } = await answer.restartEnded();
        await restarted.untilFinished();
        await restartedBridge.stop();

        expect(restarted.stream!.aborted).toBe("skip");
        const parts = restarted.lastStart!.opts!.messages!.list().map(({ part }) => part);
        expect(parts).toEqual(["final:0", null]);
      });

      it("the next Core waits until it can read the store", async () => {
        const transcriptStore = storedAnswer(2);
        const answer = await startStoredAnswer("discord:chan:lost_end_read", { transcriptStore });
        await answer.bridge.stop();
        jest.useFakeTimers();
        const unread = spyOn(transcriptStore, "getRequestTranscript").mockImplementation(() =>
          Result.err(
            new TranscriptStoreSqliteDriverFailure({
              operation: "get transcript",
              code: "SQLITE_IOERR",
              message: "disk I/O error",
            }),
          ),
        );
        const { restarted, restartedBridge } = await answer.restartEnded();
        await passMinute();
        expect(unread).toHaveBeenCalled();
        expect(restarted.starts).toEqual([]);

        unread.mockRestore();
        await passMinute();
        jest.useRealTimers();
        await restartedBridge.stop();

        expectEnd(restarted, "the answer");
        expect(answer.settledRun()).toBe(1);
      });
    });

    it("stores a run that the store had refused, with its messages, and settles it", async () => {
      const requestId = "discord:chan:refused_for_a_while";
      const { answers, setDelivery } = createTestAnswers();
      setDelivery(requestId, "accepted");
      const refused = spyOn(answers, "beginUnstoredRun").mockImplementation(() =>
        Result.err(new AnswerStoreFailed({ code: "SQLITE_FULL", message: "The disk is full" })),
      );
      const relay = await startRelay(requestId, { answers });
      await relay.publishReply({});
      const messages = relay.adapter.lastStart!.opts!.messages!;
      const refOf = (messageId: string): MsgRef => ({
        platform: "discord",
        channelId: sessionId,
        messageId,
      });
      messages.adopt("preview:0:0", refOf("m_1"));
      expect(answers.get(requestId).unwrap()).toBeNull();

      refused.mockRestore();
      messages.adopt("preview:1:0", refOf("m_2"));
      const stored = answers.get(requestId).unwrap();
      expect(stored?.messages.map(({ messageId }) => messageId)).toEqual(["m_1", "m_2"]);

      await relay.publishFinal("Done.");
      expect(answers.get(requestId).unwrap()?.settledRun).toBe(1);
      await relay.bridge.stop();
    });

    it("settles an answer when the store takes its run only after its end", async () => {
      const requestId = "discord:chan:refused_until_the_end";
      const { answers, setDelivery } = createTestAnswers();
      setDelivery(requestId, "accepted");
      const refused = spyOn(answers, "beginUnstoredRun").mockImplementation(() =>
        Result.err(new AnswerStoreFailed({ code: "SQLITE_FULL", message: "The disk is full" })),
      );
      const relay = await startRelay(requestId, { answers });
      await relay.publishReply({});
      jest.useFakeTimers();
      await relay.publishFinal("Done.");
      expect(finishedAnswers(relay.adapter)).toEqual(["Done."]);

      refused.mockRestore();
      jest.advanceTimersByTime(60_000);
      expect(answers.get(requestId).unwrap()).toMatchObject({ run: 1, settledRun: 1 });
      jest.useRealTimers();
      await relay.bridge.stop();
    });

    describe("when the store refuses a write", () => {
      const diskIsFull = () =>
        Result.err(new AnswerStoreFailed({ code: "SQLITE_FULL", message: "The disk is full" }));
      const refOf = (messageId: string): MsgRef => ({
        platform: "discord",
        channelId: sessionId,
        messageId,
      });
      /** Longer than the relay waits before each of its first attempts. */
      const passRetries = () => jest.advanceTimersByTime(60_000);

      it.each(["saveMessage", "removeMessage", "recordMove", "settle"] as const)(
        "repeats it before the answer counts as settled (%s)",
        async (write) => {
          const answer = await startStoredAnswer(`discord:chan:refused_${write}`);
          const { adapter, answers, bridge, run, publishOutput, publishReanchor } = answer;
          jest.useFakeTimers();
          const refused = spyOn(answers, write).mockImplementation(diskIsFull);
          const messages = adapter.lastStart!.opts!.messages!;
          for (const id of ["m_1", "m_2"]) messages.adopt(`kept:${id}`, refOf(id));
          messages.removedRef(refOf("m_2"));
          await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Above." });
          await publishReanchor();
          await publishOutput(EvtAgentOutputResponseText, { run, finalText: "Above.Below." });
          expect(finishedAnswers(adapter)).toEqual(["Below."]);
          passRetries();
          expect(answer.settledRun()).toBe(0);

          refused.mockRestore();
          passRetries();
          jest.useRealTimers();
          await bridge.stop();
          const stored = answers.get(`discord:chan:refused_${write}`).unwrap();
          expect(stored).toMatchObject({ settledRun: run, moves: [{}] });
          expect(stored?.messages.map(({ messageId }) => messageId)).toEqual(["m_1"]);
        },
      );

      it("repeats the cancel of an answer that has no relay", async () => {
        const requestId = "discord:chan:refused_cancel";
        const answer = await startStoredAnswer(requestId);
        const { answers, bridge, bus } = answer;
        await bridge.stop();
        const restartedBridge = await answer.startBridge(new FakeAdapter());
        jest.useFakeTimers();
        const refused = spyOn(answers, "cancel").mockImplementation(diskIsFull);
        await bus.publish(
          lilacEventTypes.CmdRequestMessage,
          interruptRequest({ cancel: true, requiresActive: false }),
          { headers: discordHeaders(requestId) },
        );
        expect(refused).toHaveBeenCalled();
        expect(answers.get(requestId).unwrap()?.cancelled).toBe(false);

        refused.mockRestore();
        passRetries();
        jest.useRealTimers();
        expect(answers.get(requestId).unwrap()?.cancelled).toBe(true);
        await restartedBridge.stop();
      });

      it("comes back to the answer only when the store has all of its messages", async () => {
        const answer = await startStoredAnswer("discord:chan:refused_record");
        const { adapter, answers, bridge, run, publishOutput } = answer;
        jest.useFakeTimers();
        const refused = spyOn(answers, "saveMessage").mockImplementation(diskIsFull);
        const messages = adapter.lastStart!.opts!.messages!;
        messages.adopt("final:0", refOf("m_1"));
        messages.recheckIn(0);
        await publishOutput(EvtAgentOutputResponseText, { run, finalText: "Done." });
        answer.endRequest();
        passRetries();
        expect(adapter.starts).toHaveLength(1);

        const startOutput = adapter.startOutput.bind(adapter);
        const continued = Promise.withResolvers<void>();
        using _started = spyOn(adapter, "startOutput").mockImplementation((...input) => {
          continued.resolve();
          return startOutput(...input);
        });
        refused.mockRestore();
        passRetries();
        jest.useRealTimers();
        await continued.promise;
        expect(adapter.lastStart!.opts!.messages!.find("final:0")?.ref).toEqual(refOf("m_1"));
        await bridge.stop();
      });

      it("does not give a message to a later answer of the request", async () => {
        const requestId = "discord:chan:refused_for_another";
        const { answers, beginRun } = createTestAnswers();
        const relay = await startRelay(requestId, { answers });
        await relay.publishReply(beginRun({ requestId, sessionId, delivery: "one" }));
        jest.useFakeTimers();
        const refused = spyOn(answers, "saveMessage").mockImplementation(diskIsFull);
        relay.adapter.lastStart!.opts!.messages!.adopt("final:0", refOf("m_1"));
        beginRun({ requestId, sessionId, delivery: "two" });

        refused.mockRestore();
        passRetries();
        jest.useRealTimers();
        expect(answers.get(requestId).unwrap()?.messages).toEqual([]);
        await relay.bridge.stop();
      });

      it("posts the last text of a run that had no number at first", async () => {
        const answer = await startStoredAnswer("discord:chan:numbered_late");
        const { adapter, bridge, publishOutput } = answer;
        const { run } = answer.begin();
        await publishOutput(EvtAgentOutputDeltaText, { delta: "Do" });
        await publishOutput(EvtAgentOutputResponseText, { run, finalText: "Done." });

        expect(finishedAnswers(adapter)).toEqual(["Done."]);
        expect(answer.settledRun()).toBe(run);
        await bridge.stop();
      });
    });

    it("comes back to an answer whose run the store had refused", async () => {
      const requestId = "discord:chan:refused_run";
      const { answers, setDelivery } = createTestAnswers();
      setDelivery(requestId, "accepted");
      const relay = await startRelay(requestId, { answers });
      await relay.publishReply({});
      expect(relay.adapter.lastStart?.opts?.mayBePosted).toBe(true);
      const messageId = "m_posted";
      relay.adapter.lastStart!.opts!.messages!.adopt("final:0", {
        platform: "discord",
        channelId: sessionId,
        messageId,
      });
      await relay.bridge.stop();
      await relay.bus.publish(
        EvtAgentOutputResponseText,
        { finalText: "Done." },
        { headers: discordHeaders(requestId) },
      );
      setDelivery(requestId, "terminal", "completed");

      const restarted = new FakeAdapter();
      restarted.postsWholeText = true;
      const restartedBridge = await relay.startBridge(restarted);
      await restarted.untilFinished();
      await restartedBridge.stop();

      const recorded = restarted.lastStart!.opts!.messages!.list();
      expect(recorded.map(({ ref }) => ref?.messageId)).toContain(messageId);
      expect(finishedAnswers(restarted)).toEqual(["Done."]);
      expect(answers.listUnsettled("discord").unwrap()).toEqual([]);
    });

    describe("after a run whose number the store had refused", () => {
      async function startRepeatedRun(requestId: string) {
        const { answers, beginRun, setDelivery } = createTestAnswers();
        setDelivery(requestId, "accepted");
        const relay = await startRelay(requestId, { answers });
        await relay.publishReply({});
        await relay.bridge.stop();
        const publishUnread = (data: { readonly run?: number; readonly finalText: string }) =>
          relay.bus.publish(EvtAgentOutputResponseText, data, {
            headers: discordHeaders(requestId),
          });
        await publishUnread({ finalText: "Error: The disk is full" });
        // The clock can be set back while Core is down, so the run seems older than that output.
        const begin = () =>
          beginRun({ requestId, sessionId, delivery: "one", resumes: true, now: 1 });
        return { ...relay, answers, publishUnread, setDelivery, begin };
      }

      it("goes on with the numbered run when the reply event of the one before comes again", async () => {
        const { publishReply, publishUnread, redeliverRequestEvent, startBridge, begin } =
          await startRepeatedRun("discord:chan:repeated_reply");
        const { run, firstRun } = begin();

        const restarted = new FakeAdapter();
        const restartedBridge = await startBridge(restarted);
        await redeliverRequestEvent(0);
        await publishReply({ run, firstRun });
        await publishUnread({ run, finalText: "Done." });
        await restarted.untilFinished();
        await restartedBridge.stop();

        expect(finishedAnswers(restarted)).toEqual(["Done."]);
      });

      it("ends the answer with the text of the numbered run", async () => {
        const requestId = "discord:chan:repeated_end";
        const { answers, publishUnread, setDelivery, startBridge, begin } =
          await startRepeatedRun(requestId);
        const { run } = begin();
        await publishUnread({ run, finalText: "Done." });
        setDelivery(requestId, "terminal", "completed");

        const restarted = new FakeAdapter();
        const restartedBridge = await startBridge(restarted);
        await restarted.untilFinished();
        await restartedBridge.stop();

        expect(finishedAnswers(restarted)).toEqual(["Done."]);
        expect(answers.listUnsettled("discord").unwrap()).toEqual([]);
      });
    });

    it("keeps the end of an unnumbered run for a later delivery of the request", async () => {
      const requestId = "discord:chan:unnumbered_delivery";
      const { answers, beginRun, setDelivery } = createTestAnswers();
      beginRun({ requestId, sessionId, delivery: "one" });
      const { run } = beginRun({ requestId, sessionId, delivery: "one" });
      answers.settle({ requestId, run }).unwrap();
      setDelivery(requestId, "accepted", undefined, "two");
      const { adapter, bridge, bus, publishReply } = await startRelay(requestId, { answers });
      await publishReply({});
      await bus.publish(
        EvtAgentOutputResponseText,
        { finalText: "Error: The disk is full" },
        { headers: discordHeaders(requestId) },
      );
      await adapter.untilFinished();
      await bridge.stop();

      expect(finishedAnswers(adapter)).toEqual(["Error: The disk is full"]);
    });

    it("keeps the end of an unnumbered run when late output of an older run follows", async () => {
      const answer = await startStoredAnswer("discord:chan:late_older_output");
      const { adapter, bridge, bus, run, publishOutput } = answer;
      const headers = discordHeaders("discord:chan:late_older_output");
      await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Half" });
      expect(finishedAnswers(adapter)).toEqual([]);
      await bridge.stop();
      await bus.publish(EvtAgentOutputResponseText, { finalText: "Done." }, { headers });
      await bus.publish(EvtAgentOutputDeltaText, { run, delta: " late" }, { headers });

      const { restarted, restartedBridge } = await answer.restartEnded();
      await restarted.untilFinished();
      await restartedBridge.stop();

      expect(finishedAnswers(restarted)).toEqual(["Done."]);
    });

    it("tells the output when an earlier relay can have posted the answer", async () => {
      const isInDoubt = (adapter: FakeAdapter) => adapter.starts.at(-1)!.opts?.mayBePosted;
      const { answers, beginRun, setDelivery } = createTestAnswers();
      const fresh = await startRelay("discord:chan:fresh", { answers });
      setDelivery("discord:chan:fresh", "accepted");
      await fresh.publishReply(beginRun({ requestId: "discord:chan:fresh", sessionId }));
      expect(isInDoubt(fresh.adapter)).toBe(false);
      await fresh.bridge.stop();

      const answer = await startStoredAnswer("discord:chan:in_doubt");
      await answer.bridge.stop();

      const restarted = new FakeAdapter();
      const restartedBridge = await answer.startBridge(restarted);
      await answer.redeliverRequestEvent(0);
      expect(isInDoubt(restarted)).toBe(true);
      await restartedBridge.stop();
      await answer.publishUnread("Done.");

      const { restarted: ended, restartedBridge: endedBridge } = await answer.restartEnded();
      await ended.untilFinished();
      expect(isInDoubt(ended)).toBe(true);
      await endedBridge.stop();
    });

    it.each([
      { resumes: true, repeatedText: "Done." },
      { resumes: false, repeatedText: undefined },
    ])(
      "tells the output what a run without a record has posted, resumed: $resumes",
      async ({ resumes, repeatedText }) => {
        const requestId = "discord:chan:unrecorded_answer";
        const { answers, beginRun } = createTestAnswers();
        const { adapter, bridge, bus, publishReply } = await startRelay(requestId, { answers });
        const headers = discordHeaders(requestId);
        await bus.publish(EvtAgentOutputResponseText, { finalText: "Done." }, { headers });
        // A run that does not resume belongs to another delivery, and the one before keeps its answer.
        if (!resumes) beginRun({ requestId, sessionId, delivery: "one" });
        const delivery = resumes ? "one" : "two";
        const { run, firstRun } = beginRun({ requestId, sessionId, delivery, resumes });
        await bus.publish(EvtAgentOutputDeltaText, { run, delta: "Again" }, { headers });
        await publishReply({ run, firstRun });

        expect(run).toBe(2);
        expect(adapter.lastStart!.opts!.repeatedText).toBe(repeatedText);
        await bridge.stop();
      },
    );

    it("tells the output that a message is of another answer without a transcript", async () => {
      const { answers, beginRun } = createTestAnswers();
      const requestId = "discord:chan:own_notice";
      for (const id of ["discord:chan:other_notice", requestId])
        beginRun({ requestId: id, sessionId });
      const save = (id: string, messageId: string) =>
        answers.saveMessage(id, { key: messageId, part: "final:0", messageId, createdAt: 1 });
      save("discord:chan:other_notice", "m_other").unwrap();
      save(requestId, "m_own").unwrap();
      const { adapter, bridge, publishReply } = await startRelay(requestId, { answers });
      await publishReply({ run: 1, firstRun: 1 });

      const isOfOther = (messageId: string) =>
        adapter.lastStart?.opts?.isOfOtherRequest?.({
          platform: "discord",
          channelId: sessionId,
          messageId,
        });
      expect(["m_other", "m_own", "m_unknown"].map(isOfOther)).toEqual([true, false, false]);
      const owner = (messageId: string) =>
        adapter.lastStart?.opts?.messageOwnership?.({
          platform: "discord",
          channelId: sessionId,
          messageId,
        });
      expect(["m_other", "m_own", "m_unknown"].map(owner)).toEqual(["other", "own", "unknown"]);
      using refused = spyOn(answers, "requestOfMessage").mockImplementation(() =>
        Result.err(new AnswerStoreFailed({ code: "SQLITE_IOERR_READ", message: "disk" })),
      );
      expect(owner("m_other")).toBe("unread");
      expect(isOfOther("m_other")).toBe(true);
      expect(refused).toHaveBeenCalled();
      await bridge.stop();
    });

    it("waits to recover existing messages while the answer store cannot be read", async () => {
      const { answers, beginRun } = createTestAnswers();
      const { run, firstRun } = beginRun({ requestId: "discord:chan:unread", sessionId });
      using _failed = spyOn(answers, "get").mockImplementation(() =>
        Result.err(new AnswerStoreFailed({ code: "SQLITE_IOERR_READ", message: "disk I/O error" })),
      );
      const { adapter, bridge, publishReply, redeliverRequestEvent } = await startRelay(
        "discord:chan:unread",
        {
          answers,
        },
      );
      await publishReply({ run, firstRun });

      expect(adapter.lastStart).toBeNull();
      _failed.mockRestore();
      await redeliverRequestEvent(0);
      expect(adapter.starts).toHaveLength(1);
      await bridge.stop();
    });

    it.each([
      { recorded: ["m_1"], resumed: undefined, discarded: ["m_2", "m_3"] },
      { recorded: [], resumed: "m_3", discarded: ["m_1", "m_2"] },
    ])(
      "discards messages that only the transcript knows, with $recorded.length recorded",
      async (input) => {
        const requestId = `discord:chan:unrecorded_${input.recorded.length}`;
        const linked = ["m_1", "m_2", "m_3"].map((messageId): MsgRef => {
          return { platform: "discord", channelId: "chan", messageId };
        });
        const { transcriptStore } = recordingTranscriptStore({
          listSurfaceMessagesForRequest: () => linked,
        });
        const answer = await startStoredAnswer(requestId, { transcriptStore });
        await answer.bridge.stop();
        for (const { key } of answer.answers.get(requestId).unwrap()!.messages) {
          answer.answers.removeMessage(key).unwrap();
        }
        for (const messageId of input.recorded) {
          const message = { key: messageId, part: "final:0", createdAt: 1, messageId };
          answer.answers.saveMessage(requestId, message).unwrap();
        }
        await answer.publishUnread("Done.");

        const { restarted, restartedBridge } = await answer.restartEnded();
        await restarted.untilFinished();
        await restartedBridge.stop();

        const { messages, resumeAt } = restarted.starts[0]!.opts!;
        const discarded = messages!.list().filter(({ part }) => part === null);
        expect(discarded.map(({ ref }) => ref?.messageId)).toEqual([...input.discarded]);
        expect(resumeAt?.messageId).toBe(input.resumed);
      },
    );

    it("posts the end once when its reply event comes while the continuation starts", async () => {
      const answer = await startStoredAnswer("discord:chan:continued_first");
      await answer.bridge.stop();
      await answer.publishUnread("Done.");

      const { restarted, restartedBridge } = await answer.restartEnded();
      await answer.redeliverRequestEvent(0);
      await restarted.untilFinished();
      await restartedBridge.stop();

      expect(restarted.starts).toHaveLength(1);
      expect(finishedAnswers(restarted)).toEqual(["Done."]);
      expect(answer.settledRun()).toBe(1);
    });

    it.each([
      { first: "starts it late", fails: false },
      { first: "fails", fails: true },
    ])(
      "starts one relay for a reply event that comes twice when the first $first",
      async (input) => {
        const answer = await startStoredAnswer(`discord:chan:twice_${input.fails}`);
        await answer.bridge.stop();
        const restarted = new FakeAdapter();
        const restartedBridge = await answer.startBridge(restarted);
        const release = Promise.withResolvers<void>();
        const fetchTopic = answer.bus.fetchTopic.bind(answer.bus);
        const fetched = spyOn(answer.bus, "fetchTopic").mockImplementationOnce(
          async (topic, options) => {
            await release.promise;
            if (input.fails) throw new Error("The connection is closed.");
            return fetchTopic(topic, options);
          },
        );

        const first = answer.redeliverRequestEvent(0).catch(() => undefined);
        expect(fetched).toHaveBeenCalledTimes(1);
        const second = answer.redeliverRequestEvent(0);
        release.resolve();
        await Promise.all([first, second]);

        expect(restarted.starts).toHaveLength(1);
        await restartedBridge.stop();
        fetched.mockRestore();
      },
    );

    it("posts the end once when a continuation comes while its reply event is handled", async () => {
      const answer = await startStoredAnswer("discord:chan:handled_first");
      await answer.bridge.stop();
      await answer.publishUnread("Done.");
      jest.useFakeTimers();
      const restarted = new FakeAdapter();
      const restartedBridge = await answer.startBridge(restarted);
      const release = Promise.withResolvers<void>();
      const fetchTopic = answer.bus.fetchTopic.bind(answer.bus);
      const fetched = spyOn(answer.bus, "fetchTopic").mockImplementationOnce(
        async (topic, options) => {
          await release.promise;
          return fetchTopic(topic, options);
        },
      );

      const handled = answer.redeliverRequestEvent(0);
      expect(fetched).toHaveBeenCalledTimes(1);
      answer.endRequest();
      jest.advanceTimersByTime(60_000);
      jest.useRealTimers();
      release.resolve();
      await handled;
      await restarted.untilFinished();
      await restartedBridge.stop();
      fetched.mockRestore();

      expect(restarted.starts).toHaveLength(1);
      expect(finishedAnswers(restarted)).toEqual(["Done."]);
    });

    it.each([
      ["settles an answer that the surface refuses for good", SurfacePermissionDenied, 1],
      ["comes back to an answer that the surface cannot take now", SurfaceUnavailable, 0],
    ] as const)("%s", async (_name, Refusal, settledRun) => {
      const answer = await startStoredAnswer("discord:chan:refused");
      const { adapter, bridge, run, publishOutput } = answer;
      await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Do" });
      const { messages } = adapter.lastStart!.opts!;
      messages!.adopt("preview:0:0", { platform: "discord", channelId: "chan", messageId: "m_1" });
      messages!.discard(() => true);
      adapter.stream!.nextPushFailure = new Error("refused");
      adapter.sendMsg = async () =>
        Result.err(
          new Refusal({ platform: "discord", operation: "send-message", message: "refused" }),
        );

      await publishOutput(EvtAgentOutputResponseText, { run, finalText: "Done." });

      expect(answer.settledRun()).toBe(settledRun);
      await bridge.stop();
    });

    describe("while the store refuses to link the answer to its work", () => {
      const posted = { platform: "discord", channelId: sessionId, messageId: "m_1" } as const;

      async function startUnlinkedAnswer(requestId: string) {
        const link = { isRefused: true };
        const { linked, transcriptStore } = recordingTranscriptStore();
        const { linkSurfaceMessagesToRequest } = transcriptStore;
        transcriptStore.linkSurfaceMessagesToRequest = (input) => {
          if (link.isRefused) throw new Error("database or disk is full");
          linkSurfaceMessagesToRequest(input);
        };
        const answer = await startStoredAnswer(requestId, {
          postsWholeText: true,
          transcriptStore,
        });
        answer.adapter.lastStart!.opts!.messages!.adopt("final:0", posted);
        const settled = Promise.withResolvers<void>();
        const settle = answer.answers.settle.bind(answer.answers);
        answer.answers.settle = (input) => {
          settled.resolve();
          return settle(input);
        };
        return { ...answer, link, linked, untilSettled: () => settled.promise };
      }

      it("comes back to a posted answer until it is linked", async () => {
        const answer = await startUnlinkedAnswer("discord:chan:unlinked");
        const { run, publishOutput } = answer;
        await publishOutput(EvtAgentOutputResponseText, { run, finalText: "Done." });
        await answer.bridge.stop();
        expect(finishedAnswers(answer.adapter)).toEqual(["Done."]);
        expect(answer.settledRun()).toBe(0);

        answer.link.isRefused = false;
        const { restartedBridge } = await answer.restartEnded();
        await answer.untilSettled();
        await restartedBridge.stop();

        expect(answer.linked).toContainEqual(posted);
        expect(answer.settledRun()).toBe(run);
      });

      it("links the part that a cancelled answer leaves", async () => {
        const answer = await startUnlinkedAnswer("discord:chan:unlinked_cancel");
        await answer.bridge.stop();
        answer.link.isRefused = false;

        const { restarted, restartedBridge } = await answer.restartEnded("cancelled");
        await answer.untilSettled();
        await restartedBridge.stop();

        expect(restarted.stream!.aborted).toBe("cancel");
        expect(answer.linked).toEqual([posted]);
        expect(answer.settledRun()).toBe(answer.run);
      });
    });

    it("posts the answer once when the number of a recovered run could not be stored", async () => {
      const answer = await startStoredAnswer("discord:chan:unstored_run");
      await answer.bridge.stop();
      await answer.publishUnread("First try.");
      const restarted = new FakeAdapter();
      const restartedBridge = await answer.startBridge(restarted);

      await answer.publishReply({ run: 2, firstRun: 1 });
      expect(finishedAnswers(restarted)).toEqual([]);
      await answer.publishOutput(EvtAgentOutputResponseText, { run: 2, finalText: "Done." });
      expect(finishedAnswers(restarted)).toEqual(["Done."]);
      await restartedBridge.stop();
      expect(answer.settledRun()).toBe(2);

      const { restarted: later, restartedBridge: laterBridge } = await answer.restartEnded();
      await laterBridge.stop();
      expect(later.starts).toEqual([]);
    });

    it("posts the end that a crash has left when a late cancel holds the request open", async () => {
      const answer = await startStoredAnswer("discord:chan:held_open");
      await answer.bridge.stop();
      await answer.publishUnread("Done.");
      jest.useFakeTimers();
      const restarted = new FakeAdapter();
      const restartedBridge = await answer.startBridge(restarted);
      expect(restarted.starts).toEqual([]);

      answer.endRequest();
      jest.advanceTimersByTime(60_000);
      jest.useRealTimers();
      await restarted.untilFinished();

      expect(finishedAnswers(restarted)).toEqual(["Done."]);
      await restartedBridge.stop();
    });

    it("polling for a live run does not consume the retry budget for its answer", async () => {
      const answer = await startStoredAnswer("discord:chan:still_running");
      await answer.bridge.stop();
      await answer.publishUnread("Done.");
      jest.useFakeTimers();
      const next = new FakeAdapter();
      const restarted = await answer.startBridge(next);
      jest.advanceTimersByTime(12 * 60_000);
      expect(next.starts).toEqual([]);
      answer.endRequest();
      using started = spyOn(next, "startOutput");
      jest.advanceTimersByTime(60_000);
      await next.untilFinished();
      await restarted.stop();
      expect(started).toHaveBeenCalledTimes(1);
      expect(finishedAnswers(next)).toEqual(["Done."]);
    });

    it.each([
      ["for a moment", "listUnsettled", 1_000, 60_000],
      ["for a moment", "get", 1_000, 60_000],
      ["for many attempts", "get", 10 * 60_000, 60 * 60_000],
    ] as const)(
      "comes back to an ended answer when the store cannot be read %s (%s)",
      async (_name, read, failsForMs, repairedWithinMs) => {
        const answer = await startStoredAnswer("discord:chan:unread");
        await answer.bridge.stop();
        await answer.publishUnread("Done.");
        answer.endRequest();
        jest.useFakeTimers();
        const failed = spyOn(answer.answers, read).mockImplementation(() =>
          Result.err(new AnswerStoreFailed({ code: "SQLITE_IOERR_READ", message: "disk" })),
        );
        const restarted = new FakeAdapter();
        const restartedBridge = await answer.startBridge(restarted);
        jest.advanceTimersByTime(failsForMs);
        expect(failed).toHaveBeenCalled();
        expect(restarted.starts).toEqual([]);

        failed.mockRestore();
        jest.advanceTimersByTime(repairedWithinMs);
        jest.useRealTimers();
        await restarted.untilFinished();
        await restartedBridge.stop();

        expect(finishedAnswers(restarted)).toEqual(["Done."]);
      },
    );

    it.each<{ state: string; settled: boolean; answers: string[] }>([
      { state: "settled", settled: true, answers: [] },
      { state: "not settled", settled: false, answers: ["Done."] },
    ])(
      "waits for the store when an old reply event comes and its answer is $state",
      async (row) => {
        const answer = await startStoredAnswer(`discord:chan:old_event_${row.settled}`);
        const { run } = answer;
        if (row.settled)
          await answer.publishOutput(EvtAgentOutputResponseText, { run, finalText: "Done." });
        await answer.bridge.stop();
        if (!row.settled) await answer.publishUnread("Done.");
        answer.endRequest();
        expect(answer.settledRun()).toBe(row.settled ? 1 : 0);

        jest.useFakeTimers({ now: Date.now() + 1_000 });
        const failed = spyOn(answer.answers, "get").mockImplementation(() =>
          Result.err(new AnswerStoreFailed({ code: "SQLITE_IOERR_READ", message: "disk" })),
        );
        const restarted = new FakeAdapter();
        const restartedBridge = await answer.startBridge(restarted);
        await answer.redeliverRequestEvent(0);
        expect(restarted.starts).toEqual([]);

        failed.mockRestore();
        jest.advanceTimersByTime(60_000);
        jest.useRealTimers();
        if (!row.settled) await restarted.untilFinished();
        await restartedBridge.stop();
        expect(finishedAnswers(restarted)).toEqual(row.answers);
        expect(restarted.starts).toHaveLength(row.answers.length);
      },
    );

    it("repeats the moves of an earlier start where they were", async () => {
      const answer = await startStoredAnswer("discord:chan:moved");
      const { run, publishOutput, publishReanchor } = answer;
      await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Above." });
      await publishReanchor();
      await answer.bridge.stop();
      await answer.publishUnread("Above.Below.");

      const { restarted, restartedBridge } = await answer.restartEnded();
      await restarted.untilFinished();

      expect(restarted.starts.map(({ opts }) => opts?.lane)).toEqual([0, 1]);
      expect(restarted.streams[0]!.aborted).toBe("reanchor");
      expect(finishedAnswers(restarted)).toEqual(["Below."]);
      await restartedBridge.stop();
    });

    it.each([
      { lost: "the last event before a move", losesSecond: false },
      { lost: "the last events before both moves", losesSecond: true },
    ])("repeats the moves before the text below them when Redis has lost $lost", async (row) => {
      const answer = await startStoredAnswer("discord:chan:lost_move");
      const { run, publishOutput, publishReanchor } = answer;
      const publishActivity = () =>
        publishOutput(lilacEventTypes.EvtAgentOutputActivity, { run, source: "model" });
      await publishActivity();
      const first = await publishActivity();
      await publishReanchor();
      const second = await publishActivity();
      await publishReanchor();
      await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Answer." });
      await answer.bridge.stop();
      await answer.publishUnread("Answer.");
      answer.loseOutput(first.unwrap().cursor);
      if (row.losesSecond) answer.loseOutput(second.unwrap().cursor);

      const { restarted, restartedBridge } = await answer.restartEnded();
      await restarted.untilFinished();
      await restartedBridge.stop();

      const textsByLane = restarted.streams.map(({ parts }) =>
        parts.flatMap((part) =>
          part.type === "text.set" ? [part.text] : part.type === "text.delta" ? [part.delta] : [],
        ),
      );
      expect(restarted.starts.map(({ opts }) => opts?.lane)).toEqual([0, 1, 2]);
      expect(textsByLane.slice(0, 2)).toEqual([[], []]);
      expect(finishedAnswers(restarted)).toEqual(["Answer."]);
      expect(answer.settledRun()).toBe(1);
    });

    it.each(["", "Kept. "])(
      "does not replay retracted text above a move after a reset to %s",
      async (kept) => {
        const requestId = "discord:chan:moved_reset";
        const answer = await startStoredAnswer(requestId);
        const { run, publishOutput, publishReanchor } = answer;
        await publishOutput(EvtAgentOutputDeltaText, { run, delta: kept + "Said again." });
        await publishReanchor();
        await publishOutput(EvtAgentOutputTextReset, { run, text: kept });
        await answer.bridge.stop();
        await answer.publishUnread(kept + "Said again.");
        const { restarted, restartedBridge } = await answer.restartEnded();
        await restarted.untilFinished();
        await restartedBridge.stop();
        const before = restarted.streams[0]!.parts.flatMap((part) =>
          part.type === "text.delta" ? [part.delta] : [],
        );
        expect(before.join("")).toBe(kept);
        expect(finishedAnswers(restarted)).toEqual(["Said again."]);
      },
    );

    it("applies a move with no cursor as soon as the move before it is due", async () => {
      const requestId = "discord:chan:second_move";
      const answer = await startStoredAnswer(requestId);
      const { run, publishOutput, publishReanchor } = answer;
      await publishOutput(lilacEventTypes.EvtAgentOutputActivity, { run, source: "model" });
      await publishReanchor();
      await answer.bridge.stop();
      answer.answers
        .recordMove({ requestId, lane: 2, replyTo: "later", afterCursor: null })
        .unwrap();
      await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Done." });
      await answer.publishUnread("Done.");
      const { restarted, restartedBridge } = await answer.restartEnded();
      await restarted.untilFinished();
      await restartedBridge.stop();
      expect(restarted.streams[1]?.parts).toEqual([]);
      expect(restarted.lastStart?.opts?.replyTo?.messageId).toBe("later");
      expect(finishedAnswers(restarted)).toEqual(["Done."]);
    });

    it("replays the stored move before a live cancellation reaches its cursor", async () => {
      const requestId = "discord:chan:cancel_before_move";
      const answer = await startStoredAnswer(requestId);
      await answer.bridge.stop();
      answer.answers
        .recordMove({ requestId, lane: 1, replyTo: "steer", afterCursor: "10-1" })
        .unwrap();
      const next = new FakeAdapter();
      const restarted = await answer.startBridge(next);
      await answer.redeliverRequestEvent(0);
      await answer.bus.publish(
        lilacEventTypes.CmdRequestMessage,
        interruptRequest({ cancel: true }),
        {
          headers: discordHeaders(requestId),
        },
      );
      expect(next.streams.map(({ aborted }) => aborted)).toEqual(["reanchor", "cancel"]);
      expect(next.lastStart?.opts?.replyTo?.messageId).toBe("steer");
      await restarted.stop();
    });

    it("ignores the Cancel button after failure while the relay awaits the final text", async () => {
      const requestId = "discord:chan:cancel_after_failure";
      const answer = await startStoredAnswer(requestId);
      answer.setDelivery(requestId, "terminal", "failed");
      await answer.bus.publish(
        lilacEventTypes.CmdRequestMessage,
        interruptRequest({ cancel: true, requiresActive: true, source: "button" }),
        { headers: discordHeaders(requestId) },
      );
      await answer.publishOutput(EvtAgentOutputResponseText, {
        run: answer.run,
        finalText: "Error: Model unavailable.",
        adds: true,
      });
      await answer.bridge.stop();

      expect(answer.adapter.stream?.aborted).toBeUndefined();
      expect(finishedAnswers(answer.adapter)).toEqual(["Error: Model unavailable."]);
      expect(answer.settledRun()).toBe(1);
    });

    it("replays the failed answer even when an earlier relay recorded a late cancel", async () => {
      const requestId = "discord:chan:late_cancel_recovery";
      const answer = await startStoredAnswer(requestId);
      await answer.bridge.stop();
      await answer.bus.publish(
        EvtAgentOutputResponseText,
        { run: answer.run, finalText: "Error: Model unavailable.", adds: true },
        { headers: discordHeaders(requestId) },
      );
      answer.answers.cancel(requestId).unwrap();
      const { restarted, restartedBridge } = await answer.restartEnded("failed");
      await restarted.untilFinished();
      await restartedBridge.stop();

      expect(restarted.stream?.aborted).toBeUndefined();
      expect(finishedAnswers(restarted)).toEqual(["Error: Model unavailable."]);
      expect(answer.settledRun()).toBe(1);
    });

    it("honors cancellation when the recovered final would append text", async () => {
      const requestId = "discord:chan:cancel_adds";
      const answer = await startStoredAnswer(requestId);
      await answer.bridge.stop();
      await answer.bus.publish(
        EvtAgentOutputResponseText,
        { run: answer.run, finalText: "Cancelled.", adds: true },
        { headers: discordHeaders(requestId) },
      );
      const { restarted, restartedBridge } = await answer.restartEnded("cancelled");
      await restarted.untilFinished();
      await restartedBridge.stop();
      expect(restarted.stream?.aborted).toBe("cancel");
      expect(finishedAnswers(restarted)).toEqual([]);
    });

    it("ends an answer that a user has cancelled as a cancel", async () => {
      const answer = await startStoredAnswer("discord:chan:cancelled_unseen");
      await answer.bridge.stop();
      await answer.publishUnread("Done.");

      const { restarted, restartedBridge } = await answer.restartEnded("cancelled");
      await restarted.untilFinished();

      expect(restarted.stream?.aborted).toBe("cancel");
      await restartedBridge.stop();
      expect(finishedAnswers(restarted)).toEqual([]);
      expect(answer.settledRun()).toBe(1);
    });

    it("ends the tools of a run when the next one goes on with its answer", async () => {
      const answer = await startStoredAnswer("discord:chan:open_tool");
      const { adapter, bridge, publishOutput, publishReply } = answer;
      await publishOutput(lilacEventTypes.EvtAgentOutputToolCall, {
        run: 1,
        toolCallId: "tool",
        status: "start",
        display: "bash ls",
      });

      await publishReply(answer.begin());
      await publishOutput(EvtAgentOutputDeltaText, { run: 2, delta: "On" });

      const updates = adapter.stream!.parts.flatMap((part) =>
        part.type === "tool.status" ? [part.update] : [],
      );
      expect(updates.at(-1)).toMatchObject({ toolCallId: "tool", status: "end", ok: false });
      await bridge.stop();
    });

    it.each([
      { name: "a run without a number", next: {} },
      { name: "a numbered run", next: { run: 2 } },
    ])(
      "ends the tools of a run without a number when $name goes on with its answer",
      async (row) => {
        const answer = await startStoredAnswer("discord:chan:unnumbered_tool");
        const { adapter, bridge, publishOutput } = answer;
        const startTool = (toolCallId: string, run: { run?: number }) =>
          publishOutput(lilacEventTypes.EvtAgentOutputToolCall, {
            ...run,
            toolCallId,
            status: "start",
            display: "bash ls",
          });
        await startTool("old", {});
        await publishOutput(EvtAgentOutputTextReset, { ...row.next, text: "" });
        await startTool("new", row.next);

        const updates = adapter.stream!.parts.flatMap((part) =>
          part.type === "tool.status" ? [part.update] : [],
        );
        expect(updates).toMatchObject([
          { toolCallId: "old", status: "start" },
          { toolCallId: "old", status: "end", ok: false },
          { toolCallId: "new", status: "start" },
        ]);
        await bridge.stop();
      },
    );

    it("posts the files of a run that decides not to answer", async () => {
      const answer = await startStoredAnswer("discord:chan:silent_file");
      const { adapter, bridge, run, publishOutput } = answer;
      await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Let me see." });
      await publishOutput(EvtAgentOutputResponseBinary, {
        blob: await uploadTestBlob(new TextEncoder().encode("file")),
        mimeType: "text/plain",
        filename: "file.txt",
      });

      await publishOutput(EvtAgentOutputResponseText, { run, finalText: "", delivery: "skip" });

      expect(adapter.streams[0]!.aborted).toBe("skip");
      expect(adapter.stream!.parts.filter(({ type }) => type === "attachment.add")).toHaveLength(1);
      expect(finishedAnswers(adapter)).toEqual([""]);
      await bridge.stop();
    });

    describe("whose message an earlier start of Core has posted", () => {
      const refOf = (messageId: string): MsgRef => ({
        platform: "discord",
        channelId: sessionId,
        messageId,
      });
      const partsOf = (adapter: FakeAdapter) =>
        adapter
          .lastStart!.opts!.messages!.list()
          .map(({ part, ref }) => [ref?.messageId, part ?? "discarded"]);

      it("discards only the current preview while a replacement answer is pending", async () => {
        const answer = await startStoredAnswer("discord:chan:reset_keeps_final", {
          postsWholeText: true,
        });
        const { adapter, bridge, run, publishOutput } = answer;
        const messages = adapter.lastStart!.opts!.messages!;
        messages.adopt("preview:0:0", refOf("m_1"));
        messages.adopt("final:0", refOf("m_2"));
        await publishOutput(EvtAgentOutputTextReset, { run, text: "", discardPreview: true });
        expect(partsOf(adapter)).toEqual([
          ["m_1", "discarded"],
          ["m_2", "final:0"],
        ]);
        await bridge.stop();
      });

      it("keeps it when old output takes back a reply from before the answer", async () => {
        const answer = await startStoredAnswer("discord:chan:repeated_skip");
        const { adapter, bridge, run, publishOutput } = answer;
        await publishOutput(EvtAgentOutputTextReset, { run, text: "", discardPreview: true });
        await publishOutput(EvtAgentOutputDeltaText, { run, delta: "The answer." });
        adapter.lastStart!.opts!.messages!.adopt("text:0:0", refOf("m_1"));
        await bridge.stop();
        await answer.publishUnread("The answer.");

        const { restarted, restartedBridge } = await answer.restartEnded();
        await restarted.untilFinished();
        await restartedBridge.stop();

        expect(restarted.streams.map(({ aborted }) => aborted)).toEqual([undefined]);
        expect(partsOf(restarted)).toEqual([["m_1", "text:0:0"]]);
        expect(finishedAnswers(restarted)).toEqual(["The answer."]);
      });

      it("deletes it when the output ends with a reply that is taken back", async () => {
        const answer = await startStoredAnswer("discord:chan:repeated_last_skip");
        const { adapter, bridge, run, publishOutput } = answer;
        await publishOutput(EvtAgentOutputDeltaText, { run, delta: "A draft." });
        adapter.lastStart!.opts!.messages!.adopt("text:0:0", refOf("m_1"));
        await bridge.stop();
        await publishOutput(EvtAgentOutputTextReset, { run, text: "", discardPreview: true });

        const { restarted, restartedBridge } = await answer.restartEnded();
        await restarted.untilFinished();
        await restartedBridge.stop();

        expect(restarted.streams[0]!.aborted).toBe("skip");
        expect(partsOf(restarted)).toEqual([["m_1", "discarded"]]);
      });

      describe("and that shows more than Redis still has", () => {
        const whole = "Let me see.\n\nThe answer.";
        /** The next Core reads what the callback publishes, and the chat shows the whole answer. */
        const restartOn = async (
          requestId: string,
          publish: (answer: Awaited<ReturnType<typeof startStoredAnswer>>) => Promise<unknown>,
          transcriptStore?: TranscriptStore,
        ) => {
          const answer = await startStoredAnswer(requestId, { transcriptStore });
          answer.adapter.lastStart!.opts!.messages!.adopt("text:0:0", refOf("m_1"));
          await answer.bridge.stop();
          await publish(answer);
          const restarted = new FakeAdapter();
          restarted.posted.push({ messageId: "m_1", text: whole });
          const { restartedBridge } = await answer.restartEnded("completed", restarted);
          await restarted.untilFinished();
          await restartedBridge.stop();
          return restarted;
        };
        const headersOf = (requestId: string) => ({ headers: discordHeaders(requestId) });
        const takeBack = { text: "", discardPreview: true } as const;

        it("keeps it when an older run has taken back its text late", async () => {
          const requestId = "discord:chan:late_take_back";
          const restarted = await restartOn(requestId, async ({ begin, bus, run }) => {
            begin();
            const late = { run, ...takeBack };
            await bus.publish(EvtAgentOutputTextReset, late, headersOf(requestId));
          });
          expect(restarted.streams.map(({ aborted }) => aborted)).toEqual(["failed"]);
          expect(partsOf(restarted)[0]).toEqual(["m_1", "text:0:0"]);
        });

        it("writes nothing over it when only the begin of the answer is left", async () => {
          const requestId = "discord:chan:only_the_begin";
          const restarted = await restartOn(requestId, async ({ bus, run }) => {
            const begin = { run, delta: "Let me see." };
            await bus.publish(EvtAgentOutputDeltaText, begin, headersOf(requestId));
          });
          expect(restarted.streams.map(({ parts }) => parts)).toEqual([[]]);
          expect(partsOf(restarted)[0]).toEqual(["m_1", "text:0:0"]);
        });

        it("writes nothing over the text above a steer when no output is left", async () => {
          const restarted = await restartOn("discord:chan:only_the_move", async (answer) => {
            const { requestId } = answer.answers.get("discord:chan:only_the_move").unwrap()!;
            const move = { requestId, lane: 1, replyTo: "m_steer", afterCursor: null };
            answer.answers.recordMove(move).unwrap();
          });
          expect(restarted.streams.map(({ aborted }) => aborted)).toEqual(["failed"]);
          expect(restarted.lastStart!.opts!.lane).toBe(1);
        });

        it("keeps it until the stored answer stands when its run has taken back a text", async () => {
          const requestId = "discord:chan:take_back_before_the_end";
          const { transcriptStore } = recordingTranscriptStore({
            getRequestTranscript: () =>
              Result.ok({
                requestId,
                sessionId,
                requestClient: "discord",
                createdTs: 2,
                updatedTs: 2,
                messages: [],
                finalText: whole,
              }),
          });
          const restarted = await restartOn(
            requestId,
            ({ bus, run }) =>
              bus.publish(EvtAgentOutputTextReset, { run, ...takeBack }, headersOf(requestId)),
            transcriptStore,
          );
          expect(restarted.streams.map(({ aborted }) => aborted)).toEqual([undefined]);
          expect(finishedAnswers(restarted)).toEqual([whole]);
        });
      });

      it("keeps the message of a later run when an older one has taken back its text late", async () => {
        const requestId = "discord:chan:late_take_back_live";
        const answer = await startStoredAnswer(requestId);
        const { adapter, run, publishOutput } = answer;
        answer.begin();
        adapter.lastStart!.opts!.messages!.adopt("text:0:0", refOf("m_1"));
        await publishOutput(EvtAgentOutputTextReset, { run, text: "", discardPreview: true });
        expect(adapter.streams.map(({ aborted }) => aborted)).toEqual([undefined]);
        expect(partsOf(adapter)).toEqual([["m_1", "text:0:0"]]);
        await answer.bridge.stop();
      });

      it("keeps the files of a run that decided not to answer", async () => {
        const answer = await startStoredAnswer("discord:chan:repeated_files");
        const { adapter, bridge, run, publishOutput } = answer;
        await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Let me see." });
        await publishOutput(EvtAgentOutputResponseBinary, {
          blob: await uploadTestBlob(new TextEncoder().encode("file")),
          mimeType: "text/plain",
          filename: "file.txt",
        });
        const messages = adapter.lastStart!.opts!.messages!;
        messages.adopt("text:0:0", refOf("m_text"));
        messages.adopt("final:0", refOf("m_file"));
        messages.adopt("files:0:0", refOf("m_more_files"));
        await bridge.stop();
        await publishOutput(EvtAgentOutputResponseText, { run, finalText: "", delivery: "skip" });

        const { restarted, restartedBridge } = await answer.restartEnded();
        await restarted.untilFinished();
        await restartedBridge.stop();

        expect(partsOf(restarted)).toEqual([
          ["m_text", "discarded"],
          ["m_file", "final:0"],
          ["m_more_files", "files:0:0"],
        ]);
      });
    });

    describe("with a file that the blob storage does not have", () => {
      const fileOf = (blob: BlobHandleV1) => ({
        blob,
        mimeType: "text/plain",
        filename: "report.txt",
      });
      const lostFile = () =>
        fileOf({ version: 1, objectId: `b1_${crypto.randomUUID().replaceAll("-", "")}` });

      it("posts the text and names the file", async () => {
        const answer = await startStoredAnswer("discord:chan:lost_file");
        const { adapter, bridge, run, publishOutput } = answer;
        await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Here it is." });
        await publishOutput(EvtAgentOutputResponseBinary, lostFile());

        await publishOutput(EvtAgentOutputResponseText, { run, finalText: "Here it is." });

        expect(finishedAnswers(adapter)).toEqual(["Here it is.\n\nCould not attach `report.txt`."]);
        expect(answer.settledRun()).toBe(1);
        await bridge.stop();
      });

      /** A storage that refuses the first reads, and a clock that passes while the relay waits. */
      async function refusingStorage(refusals: number) {
        const store = await defaultBlobStore();
        let now = 0;
        let reads = 0;
        const open: BlobStore["open"] = async (ref) => {
          reads += 1;
          if (reads > refusals) return store.open(ref);
          const refused = { kind: "unavailable", operation: "open", message: "refused" } as const;
          return Result.err(new BlobAdapterFailure(refused));
        };
        const sleep = async (durationMs: number) => {
          now += durationMs;
        };
        const blobStore = new Proxy(store, {
          get(target, property) {
            if (property === "open") return open;
            const value: unknown = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        return { blobStore, retryClock: { now: () => now, sleep }, waitedMs: () => now };
      }
      const storedFile = async () => fileOf(await uploadTestBlob(new TextEncoder().encode("file")));

      it.each([
        { refusals: 1, delivery: "reply", text: "Here it is." },
        { refusals: 4, delivery: "reply", text: "Here it is." },
        { refusals: 4, delivery: "skip", text: "" },
      ] as const)(
        "posts a file after $refusals refused reads, with delivery $delivery",
        async ({ refusals, delivery, text }) => {
          const { waitedMs, ...storage } = await refusingStorage(refusals);
          const requestId = `discord:chan:refused_${refusals}_${delivery}`;
          const answer = await startStoredAnswer(requestId, storage);
          const { adapter, bridge, run, publishOutput } = answer;
          await publishOutput(EvtAgentOutputResponseBinary, await storedFile());
          await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Here" });
          expect(waitedMs()).toBe(0);
          expect(adapter.stream!.parts.map(({ type }) => type)).toEqual(["text.delta"]);

          await publishOutput(EvtAgentOutputResponseText, { run, finalText: text, delivery });

          expect(finishedAnswers(adapter)).toEqual([text]);
          const added = adapter.stream!.parts.filter(({ type }) => type === "attachment.add");
          expect(added).toHaveLength(1);
          expect(answer.settledRun()).toBe(1);
          await bridge.stop();
        },
      );

      it("names a file that the storage does not give in time", async () => {
        const { waitedMs, ...storage } = await refusingStorage(Number.POSITIVE_INFINITY);
        const answer = await startStoredAnswer("discord:chan:never_read", storage);
        const { adapter, bridge, run, publishOutput } = answer;
        await publishOutput(EvtAgentOutputResponseBinary, await storedFile());

        await publishOutput(EvtAgentOutputResponseText, { run, finalText: "Here it is." });

        expect(finishedAnswers(adapter)).toEqual(["Here it is.\n\nCould not attach `report.txt`."]);
        expect(waitedMs()).toBeGreaterThan(60_000);
        expect(waitedMs()).toBeLessThanOrEqual(120_000);
        await bridge.stop();
      });

      it("waits once for an upload that a crash has left unfinished", async () => {
        const { blobStore } = await refusingStorage(0);
        const resolved = spyOn(blobStore, "resolve").mockImplementation(async () =>
          Result.err(new BlobResolveTimeout({ message: "still uploading" })),
        );
        const answer = await startStoredAnswer("discord:chan:unfinished_upload", { blobStore });
        const { adapter, bridge, run, publishOutput } = answer;
        await publishOutput(EvtAgentOutputResponseBinary, await storedFile());

        await publishOutput(EvtAgentOutputResponseText, { run, finalText: "Here it is." });

        expect(finishedAnswers(adapter)).toEqual(["Here it is.\n\nCould not attach `report.txt`."]);
        expect(resolved).toHaveBeenCalledTimes(1);
        resolved.mockRestore();
        await bridge.stop();
      });

      it("takes a cancel while the answer waits for its file", async () => {
        const waiting = Promise.withResolvers<void>();
        const { blobStore } = await refusingStorage(Number.POSITIVE_INFINITY);
        const retryClock = {
          now: () => 0,
          sleep: () => {
            waiting.resolve();
            return new Promise(() => {});
          },
        };
        const requestId = "discord:chan:cancel_unread_file";
        const answer = await startStoredAnswer(requestId, { blobStore, retryClock });
        const { adapter, bridge, bus, run, publishOutput } = answer;
        await publishOutput(EvtAgentOutputResponseBinary, await storedFile());
        const written = publishOutput(EvtAgentOutputResponseText, { run, finalText: "Done." });
        await waiting.promise;

        await bus.publish(lilacEventTypes.CmdRequestMessage, interruptRequest({ cancel: true }), {
          headers: discordHeaders(requestId),
        });
        await written;

        expect(adapter.stream!.aborted).toBe("cancel");
        expect(finishedAnswers(adapter)).toEqual([]);
        await bridge.stop();
      });

      it.each(["before", "while"])(
        "attaches a file to an answer that a user cancels %s it waits for its file",
        async (when) => {
          const waiting = Promise.withResolvers<void>();
          const isLate = when === "while";
          const { blobStore } = await refusingStorage(isLate ? 2 : 1);
          const retryClock = {
            now: () => 0,
            sleep: () => {
              waiting.resolve();
              return new Promise(() => {});
            },
          };
          const requestId = `discord:chan:cancel_${when}_file`;
          const answer = await startStoredAnswer(requestId, { blobStore, retryClock });
          const { adapter, answers, bridge, bus, run, publishOutput } = answer;
          if (!isLate) await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Half" });
          await publishOutput(EvtAgentOutputResponseBinary, await storedFile());
          const written = isLate
            ? publishOutput(EvtAgentOutputResponseText, { run, finalText: "Done." })
            : Promise.resolve();
          if (isLate) await waiting.promise;
          answers.cancel(requestId).unwrap();
          answer.setDelivery(requestId, "terminal", "cancelled");

          jest.useFakeTimers();
          await bus.publish(lilacEventTypes.CmdRequestMessage, interruptRequest({ cancel: true }), {
            headers: discordHeaders(requestId),
          });
          await written;
          expect(adapter.streams.map(({ aborted }) => aborted)).toEqual(["cancel"]);
          expect(answer.settledRun()).toBe(0);

          const continued = Promise.withResolvers<void>();
          const startOutput = adapter.startOutput.bind(adapter);
          using _started = spyOn(adapter, "startOutput").mockImplementation(async (...input) => {
            const started = await startOutput(...input);
            adapter.stream!.onEnd = continued.resolve;
            return started;
          });
          jest.advanceTimersByTime(60_000);
          jest.useRealTimers();
          await continued.promise;
          await bridge.stop();

          expect(adapter.streams.map(({ aborted }) => aborted)).toEqual(["cancel", "cancel"]);
          expect(adapter.stream!.parts.map(({ type }) => type)).toContain("attachment.add");
          expect(answer.settledRun()).toBe(1);
        },
      );

      it("names the file of a run that decides not to answer", async () => {
        const answer = await startStoredAnswer("discord:chan:silent_lost_file");
        const { adapter, bridge, run, publishOutput } = answer;
        await publishOutput(EvtAgentOutputResponseBinary, lostFile());

        await publishOutput(EvtAgentOutputResponseText, { run, finalText: "", delivery: "skip" });

        expect(finishedAnswers(adapter)).toEqual(["Could not attach `report.txt`."]);
        await bridge.stop();
      });

      it("says nothing of it when the run has sent the file again", async () => {
        const answer = await startStoredAnswer("discord:chan:file_again");
        const { adapter, bridge, run, publishOutput } = answer;
        await publishOutput(EvtAgentOutputResponseBinary, lostFile());
        const again = await uploadTestBlob(new TextEncoder().encode("file"));
        await publishOutput(EvtAgentOutputResponseBinary, fileOf(again));

        await publishOutput(EvtAgentOutputResponseText, { run, finalText: "Here it is." });

        expect(finishedAnswers(adapter)).toEqual(["Here it is."]);
        const added = adapter.stream!.parts.filter(({ type }) => type === "attachment.add");
        expect(added).toHaveLength(1);
        await bridge.stop();
      });
    });

    it("corrects the text above a steer when the run has changed it since", async () => {
      const answer = await startStoredAnswer("discord:chan:corrected");
      const { adapter, bridge, run, publishOutput, publishReanchor } = answer;
      await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Above." });
      await publishReanchor();
      await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Below." });

      await publishOutput(EvtAgentOutputResponseText, { run, finalText: "ABOVE.Below." });

      const correction = adapter.streams[2]!;
      expect(adapter.starts[2]!.opts?.lane).toBe(0);
      expect(correction.parts).toEqual([{ type: "text.set", text: "ABOVE." }]);
      expect(correction.aborted).toBe("reanchor");
      expect(finishedAnswers(adapter)).toEqual(["Below."]);
      await bridge.stop();
    });

    it("takes text back above each steer when the run says it again", async () => {
      const answer = await startStoredAnswer("discord:chan:said_again");
      const { adapter, bridge, run, publishOutput, publishReanchor } = answer;
      const { EvtAgentOutputTextReset } = lilacEventTypes;
      const correctionsOf = (lane: number) =>
        adapter.streams
          .filter((_, index) => adapter.starts[index]!.opts?.lane === lane)
          .slice(1)
          .map(({ parts }) => parts);
      for (const _steer of [0, 1]) {
        await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Kept. Same." });
        await publishReanchor();
        await publishOutput(EvtAgentOutputTextReset, { run, text: "Kept. " });
      }
      expect(correctionsOf(0)).toEqual([[{ type: "text.set", text: "Kept. " }]]);
      expect(correctionsOf(1)).toEqual([[{ type: "text.set", text: "" }]]);

      await publishOutput(EvtAgentOutputDeltaText, { run, delta: "Same." });
      await publishOutput(EvtAgentOutputResponseText, { run, finalText: "Kept. Same." });

      expect(finishedAnswers(adapter)).toEqual(["Same."]);
      expect(correctionsOf(0)).toHaveLength(1);
      expect(correctionsOf(1)).toHaveLength(1);
      await bridge.stop();
    });

    it("takes a cancel while the output of the request waits for the answer", async () => {
      const requestId = "discord:chan:cancel_with_output";
      const answer = await startStoredAnswer(requestId);
      const { adapter, bridge, bus, run, publishOutput } = answer;
      const pushed = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      adapter.stream!.waitToAbort = async () => {
        pushed.resolve();
        await release.promise;
      };

      const cancelled = bus.publish(
        lilacEventTypes.CmdRequestMessage,
        interruptRequest({ cancel: true }),
        { headers: discordHeaders(requestId) },
      );
      await pushed.promise;
      const written = publishOutput(EvtAgentOutputDeltaText, { run, delta: "more" });
      release.resolve();

      await Promise.all([cancelled, written]);
      expect(adapter.stream!.aborted).toBe("cancel");
      await bridge.stop();
    });
  });

  describe("runs with a number", () => {
    const { EvtAgentOutputDeltaText, EvtAgentOutputResponseText } = lilacEventTypes;

    it("keeps late text of an ended run out of the answer of its successor", async () => {
      const { adapter, bridge, publishReply, publishOutput } =
        await startRelay("discord:chan:late");

      await publishReply({ run: 1, firstRun: 1 });
      await publishOutput(EvtAgentOutputDeltaText, { run: 1, delta: "Old" });
      await publishReply({ run: 2, firstRun: 1 });
      await publishOutput(EvtAgentOutputDeltaText, { run: 2, delta: "New" });
      await publishOutput(EvtAgentOutputDeltaText, { run: 1, delta: " late" });
      await publishOutput(EvtAgentOutputResponseText, { run: 1, finalText: "Old late" });
      await publishOutput(EvtAgentOutputResponseText, { run: 2, finalText: "New" });

      expect(adapter.starts).toHaveLength(1);
      expect(JSON.stringify(adapter.stream!.parts)).not.toContain("late");
      expect(finishedAnswers(adapter)).toEqual(["New"]);
      await bridge.stop();
    });

    it("does not end the answer with the text of a run that a later one repeats", async () => {
      const requestId = "discord:chan:repeated";
      const { answers, beginRun, setDelivery } = createTestAnswers();
      for (const delivery of ["one", "one"]) beginRun({ requestId, sessionId: "chan", delivery });
      setDelivery(requestId, "accepted");
      const { adapter, bridge, publishReply, publishOutput } = await startRelay(requestId, {
        answers,
      });

      await publishReply({ run: 1, firstRun: 1 });
      await publishOutput(EvtAgentOutputResponseText, { run: 1, finalText: "First try" });
      expect(finishedAnswers(adapter)).toEqual([]);
      await publishReply({ run: 2, firstRun: 1 });
      await publishOutput(EvtAgentOutputResponseText, { run: 2, finalText: "Second try" });

      expect(finishedAnswers(adapter)).toEqual(["Second try"]);
      await bridge.stop();
    });

    it("finds its answer by number when the events are dated before the reply event", async () => {
      const requestId = "discord:chan:clock";
      const { adapter, bridge, bus, publishReply } = await startRelay(requestId);
      for (const [index, finalText] of ["Answer one.", "Answer two."].entries()) {
        await bus.publish(
          EvtAgentOutputResponseText,
          { run: index + 1, finalText },
          { headers: discordHeaders(requestId) },
        );
      }

      await publishReply({ run: 2, firstRun: 2 });

      expect(finishedAnswers(adapter)).toEqual(["Answer two."]);
      await bridge.stop();
    });

    it("replaces the text with a shorter final one, and adds a notice below it", async () => {
      const whole = await startRelay("discord:chan:whole");
      await whole.publishReply({ run: 1, firstRun: 1 });
      await whole.publishOutput(EvtAgentOutputDeltaText, { run: 1, delta: "A long draft" });
      await whole.publishOutput(EvtAgentOutputResponseText, { run: 1, finalText: "Short" });
      expect(finishedAnswers(whole.adapter)).toEqual(["Short"]);
      await whole.bridge.stop();

      const notice = await startRelay("discord:chan:notice");
      await notice.publishReply({ run: 1, firstRun: 1 });
      await notice.publishOutput(EvtAgentOutputDeltaText, { run: 1, delta: "Hi" });
      await notice.publishOutput(EvtAgentOutputResponseText, {
        run: 1,
        finalText: "Error: the model failed",
        adds: true,
      });
      expect(finishedAnswers(notice.adapter)).toEqual(["Hi\n\nError: the model failed"]);
      await notice.bridge.stop();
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

  it.each(["reanchor", "cancel", "cancel waiting in the output queue"])(
    "retries a %s when the owning delivery is temporarily unreadable",
    async (control) => {
      const requestId = "discord:chan:busy_control";
      const { answers, beginRun, setDelivery } = createTestAnswers();
      const run = beginRun({ requestId, sessionId: "chan", delivery: "one" });
      setDelivery(requestId, "accepted");
      const deliveries: DeliveryObservation[] = [];
      const { adapter, bridge, publishReply, publishDelta, bus } = await startRelay(requestId, {
        answers,
        onDelivery: (event) => deliveries.push(event),
      });
      await publishReply(run);
      await publishDelta("Above.");
      const initial = answers.get(requestId);
      using read = spyOn(answers, "get");
      if (control === "cancel waiting in the output queue") read.mockReturnValueOnce(initial);
      read.mockReturnValueOnce(
        Result.err(new AnswerStoreFailed({ code: "SQLITE_BUSY", message: "busy" })),
      );
      const headers = discordHeaders(requestId);
      const replyTo = { platform: "discord" as const, channelId: "chan", messageId: "steer" };
      if (control === "reanchor") {
        await bus.publish(
          lilacEventTypes.CmdSurfaceOutputReanchor,
          { inheritReplyTo: false, replyTo },
          { headers },
        );
        await publishDelta("Below.");
        expect(answers.get(requestId).unwrap()?.moves).toMatchObject([{ replyTo: "steer" }]);
        expect(adapter.lastStart?.opts?.replyTo).toEqual(replyTo);
        expect(adapter.stream?.parts).toEqual([{ type: "text.delta", delta: "Below." }]);
      } else {
        await bus.publish(lilacEventTypes.CmdRequestMessage, interruptRequest({ cancel: true }), {
          headers,
        });
        expect(adapter.stream?.aborted).toBe("cancel");
      }
      const commands = deliveries.filter(({ topic }) => topic.startsWith("cmd."));
      expect(commands.map(({ disposition }) => disposition)).toEqual(["retry", "commit"]);
      await bridge.stop();
    },
  );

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

  it("keeps only the current lane's final text across multiple reanchors", async () => {
    const { adapter, bridge, publishReply, publishReanchor, publishDelta, publishFinal } =
      await startRelay("discord:chan:msg_reanchor_final_text");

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
    expect(stream2.parts.some((part) => part.type === "text.set")).toBe(false);
    expect(stream2.aborted).toBe("skip");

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

  it("keeps the checkpoint of an answer above a steer that the store refuses to link", async () => {
    const deleteUnlinkedCheckpointCandidate = jest.fn(() => Result.ok(true));
    const { transcriptStore } = recordingTranscriptStore({
      linkSurfaceMessagesToRequest: () => {
        throw new Error("database or disk is full");
      },
      deleteUnlinkedCheckpointCandidate,
    });
    const { adapter, bridge, publishReply, publishReanchor, publishDelta, publishFinal } =
      await startRelay("discord:chan:msg_unlinked_checkpoint", { transcriptStore });
    await publishReply();
    adapter.lastStart!.opts!.messages!.adopt("inline:0:0", {
      platform: "discord",
      channelId: "chan",
      messageId: "m_above",
    });
    await publishDelta("a");
    await publishReanchor();
    await publishFinal("a");

    expect(adapter.streams[1]?.aborted).toBe("skip");
    expect(deleteUnlinkedCheckpointCandidate).not.toHaveBeenCalled();
    await bridge.stop();
  });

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

  it("keeps the message of an earlier answer when a later turn skips its reply", async () => {
    const { adapter, bridge, publishReply, publishDelta, publishOutput, publishFinal } =
      await startRelay("discord:chan:skip_after_answer");
    await publishReply();
    await publishDelta("The answer.");
    await publishDelta(" A draft that is skipped.");

    await publishOutput(lilacEventTypes.EvtAgentOutputTextReset, {
      text: "The answer.",
      discardPreview: true,
    });
    await publishFinal("The answer.");

    expect(adapter.deletedMsgs).toEqual([]);
    expect(adapter.streams).toHaveLength(1);
    expect(adapter.stream?.parts.at(-1)).toEqual({ type: "text.set", text: "The answer." });
    expect(adapter.stream?.finished).toBe(true);
    await bridge.stop();
  });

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
    const unlinked: Array<Parameters<NonNullable<TranscriptStore["unlinkSurfaceMessage"]>>[0]> = [];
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
    expect(unlinked).toEqual(linked.map((ref) => ({ ...ref, requestId })));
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
      createInMemoryRawBus((delivery) => deliveries.push(delivery), false),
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

    expect(deliveries.at(-1)).toMatchObject({ disposition: "stop" });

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
