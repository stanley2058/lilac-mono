import { Panic, Result } from "better-result";

import type {
  FindCardOptions,
  SurfaceAdapter,
  SurfaceToolSendResult,
  SurfaceAdapterEventSource,
  SurfaceCacheBurstProvider,
  SurfaceOperationError,
  SurfaceOperationResult,
  SurfaceOutputResult,
  SurfaceOutputStream,
  SurfaceRequestReadScopeProvider,
  StartOutputOpts,
} from "./adapter";
import {
  SurfaceOperationUnsupported,
  hasCacheBurstProvider,
  hasRequestReadScopeProvider,
  hasSurfaceChannelScopeResolver,
} from "./adapter";
import type { AdapterEvent } from "./events";
import type { SurfaceRelayPolicy, SurfaceWorkflowProgressPort } from "./runtime-descriptor";
import type { MsgRef, RegisteredSurfacePlatform, SessionRef, SurfaceMessage } from "./types";

export function signalSurfaceAdapterContractViolation(input: {
  readonly descriptorPlatform: RegisteredSurfacePlatform;
  readonly contract: string;
  readonly detail: string;
}): never {
  throw new Panic({
    message: `Surface adapter contract violation for '${input.descriptorPlatform}' at ${input.contract}: ${input.detail}`,
  });
}

function requirePlatform(input: {
  readonly descriptorPlatform: RegisteredSurfacePlatform;
  readonly contract: string;
  readonly producedPlatform: string;
}): void {
  if (input.producedPlatform === input.descriptorPlatform) return;
  signalSurfaceAdapterContractViolation({
    descriptorPlatform: input.descriptorPlatform,
    contract: input.contract,
    detail: `expected platform '${input.descriptorPlatform}', received '${input.producedPlatform}'`,
  });
}

export function requireDescriptorPlatform(
  descriptorPlatform: RegisteredSurfacePlatform,
  producedPlatform: string,
  contract: string,
): void {
  requirePlatform({ descriptorPlatform, producedPlatform, contract });
}

export function requireProducedSessionRef(
  descriptorPlatform: RegisteredSurfacePlatform,
  ref: SessionRef,
  contract: string,
  expectedSessionId?: string,
): void {
  requirePlatform({
    descriptorPlatform,
    contract,
    producedPlatform: ref.platform,
  });
  if (expectedSessionId === undefined || ref.channelId === expectedSessionId) return;
  signalSurfaceAdapterContractViolation({
    descriptorPlatform,
    contract,
    detail: `expected session '${expectedSessionId}', received '${ref.channelId}'`,
  });
}

export function requireProducedMsgRef(
  descriptorPlatform: RegisteredSurfacePlatform,
  ref: MsgRef,
  contract: string,
  expectedSessionId?: string,
): void {
  requirePlatform({
    descriptorPlatform,
    contract,
    producedPlatform: ref.platform,
  });
  if (expectedSessionId === undefined || ref.channelId === expectedSessionId) return;
  signalSurfaceAdapterContractViolation({
    descriptorPlatform,
    contract,
    detail: `expected session '${expectedSessionId}', received '${ref.channelId}'`,
  });
}

function requireProducedMessage(
  descriptorPlatform: RegisteredSurfacePlatform,
  message: SurfaceMessage,
  contract: string,
  expectedSessionId?: string,
): void {
  requireProducedMsgRef(descriptorPlatform, message.ref, `${contract}.ref`, expectedSessionId);
  requireProducedSessionRef(
    descriptorPlatform,
    message.session,
    `${contract}.session`,
    expectedSessionId,
  );
  if (message.ref.channelId === message.session.channelId) return;
  signalSurfaceAdapterContractViolation({
    descriptorPlatform,
    contract,
    detail: `message ref session '${message.ref.channelId}' disagrees with message session '${message.session.channelId}'`,
  });
}

function requireProducedMessages(
  descriptorPlatform: RegisteredSurfacePlatform,
  messages: readonly SurfaceMessage[],
  contract: string,
  expectedSessionId?: string,
): void {
  for (const [index, message] of messages.entries()) {
    requireProducedMessage(descriptorPlatform, message, `${contract}[${index}]`, expectedSessionId);
  }
}

function requireOperationError(
  descriptorPlatform: RegisteredSurfacePlatform,
  error: SurfaceOperationError,
  contract: string,
  expectedSessionId?: string,
): void {
  switch (error._tag) {
    case "SurfaceOperationUnsupported":
    case "SurfaceInvalidInput":
    case "SurfaceMessageNotFound":
    case "SurfacePermissionDenied":
    case "SurfaceRateLimited":
    case "SurfaceUnavailable":
      requirePlatform({
        descriptorPlatform,
        contract: `${contract}.error`,
        producedPlatform: error.platform,
      });
      return;
    case "SurfacePlatformMismatch":
      requirePlatform({
        descriptorPlatform,
        contract: `${contract}.error.expectedPlatform`,
        producedPlatform: error.expectedPlatform,
      });
      return;
    case "SurfaceSessionMismatch":
      return;
    case "SurfaceOperationPartiallyCompleted":
      requirePlatform({
        descriptorPlatform,
        contract: `${contract}.error`,
        producedPlatform: error.platform,
      });
      requireProducedMsgRef(
        descriptorPlatform,
        error.created,
        `${contract}.error.created`,
        expectedSessionId,
      );
      return;
  }
}

function requireOperationResult<T>(
  descriptorPlatform: RegisteredSurfacePlatform,
  result: SurfaceOperationResult<T>,
  contract: string,
  expectedSessionId?: string,
  onOk?: (value: T) => void,
): void {
  if (result.isErr()) {
    requireOperationError(descriptorPlatform, result.error, contract, expectedSessionId);
  } else {
    onOk?.(result.value);
  }
}

function guardOutputStream(
  descriptorPlatform: RegisteredSurfacePlatform,
  expectedSessionId: string,
  stream: SurfaceOutputStream,
): SurfaceOutputStream {
  const guarded: SurfaceOutputStream = {
    postsWholeText: stream.postsWholeText,
    push: async (part) => {
      const pushed = await stream.push(part);
      requireOperationResult(
        descriptorPlatform,
        pushed,
        "startOutput.stream.push",
        expectedSessionId,
      );
      return pushed;
    },
    finish: async () => {
      const finished = await stream.finish();
      requireOperationResult(
        descriptorPlatform,
        finished,
        "startOutput.stream.finish",
        expectedSessionId,
        (value) =>
          requireSurfaceOutputResult(
            descriptorPlatform,
            expectedSessionId,
            value,
            "startOutput.stream.finish",
          ),
      );
      return finished;
    },
    abort: async (reason) => {
      const aborted = await stream.abort(reason);
      requireOperationResult(
        descriptorPlatform,
        aborted,
        "startOutput.stream.abort",
        expectedSessionId,
      );
      return aborted;
    },
  };
  return guarded;
}

function requireSurfaceOutputResult(
  descriptorPlatform: RegisteredSurfacePlatform,
  expectedSessionId: string,
  output: SurfaceOutputResult,
  contract: string,
): void {
  for (const [index, ref] of output.created.entries()) {
    requireProducedMsgRef(
      descriptorPlatform,
      ref,
      `${contract}.created[${index}]`,
      expectedSessionId,
    );
  }
  requireProducedMsgRef(descriptorPlatform, output.last, `${contract}.last`, expectedSessionId);
}

const GUARDED_ADAPTERS = new WeakMap<SurfaceAdapter, RegisteredSurfacePlatform>();

class DescriptorBoundSurfaceAdapter implements SurfaceAdapter {
  constructor(
    private readonly descriptorPlatform: RegisteredSurfacePlatform,
    private readonly adapter: SurfaceAdapter,
  ) {}

  async connect(): Promise<void> {
    await this.adapter.connect();
  }

  async disconnect(options?: { readonly deadlineMs: number }): Promise<void> {
    await this.adapter.disconnect(options);
  }

  async getSelf() {
    const self = await this.adapter.getSelf();
    requirePlatform({
      descriptorPlatform: this.descriptorPlatform,
      contract: "getSelf",
      producedPlatform: self.platform,
    });
    return self;
  }

  async resolveSessionAlias(alias: string): Promise<SurfaceOperationResult<SessionRef>> {
    if (!this.adapter.resolveSessionAlias)
      return Result.err(
        new SurfaceOperationUnsupported({
          platform: this.descriptorPlatform,
          operation: "resolve-session-alias",
          message: "This surface does not support session aliases",
        }),
      );
    const resolved = await this.adapter.resolveSessionAlias(alias);
    requireOperationResult(
      this.descriptorPlatform,
      resolved,
      "resolveSessionAlias",
      undefined,
      (ref) => {
        requireProducedSessionRef(this.descriptorPlatform, ref, "resolveSessionAlias");
      },
    );
    return resolved;
  }

  async listSessions(opts?: Parameters<SurfaceAdapter["listSessions"]>[0]) {
    const listed = await this.adapter.listSessions(opts);
    requireOperationResult(this.descriptorPlatform, listed, "listSessions", undefined, (value) => {
      for (const [index, session] of value.entries()) {
        requireProducedSessionRef(
          this.descriptorPlatform,
          session.ref,
          `listSessions[${index}].ref`,
        );
      }
    });
    return listed;
  }

  async listSessionParticipants(sessionRef: SessionRef, opts?: { readonly limit?: number }) {
    const listed = await this.adapter.listSessionParticipants(sessionRef, opts);
    requireOperationResult(
      this.descriptorPlatform,
      listed,
      "listSessionParticipants",
      sessionRef.channelId,
    );
    return listed;
  }

  async startOutput(sessionRef: SessionRef, opts?: StartOutputOpts) {
    const guardedOpts = opts
      ? {
          ...opts,
          ...(opts.onMessageCreated
            ? {
                onMessageCreated: (ref: MsgRef) => {
                  requireProducedMsgRef(
                    this.descriptorPlatform,
                    ref,
                    "startOutput.onMessageCreated",
                    sessionRef.channelId,
                  );
                  opts.onMessageCreated?.(ref);
                },
              }
            : {}),
        }
      : undefined;
    const started = await this.adapter.startOutput(sessionRef, guardedOpts);
    requireOperationResult(this.descriptorPlatform, started, "startOutput", sessionRef.channelId);
    if (started.isErr()) {
      return Result.err(started.error);
    }
    return Result.ok(
      guardOutputStream(this.descriptorPlatform, sessionRef.channelId, started.value),
    );
  }

  async startTyping(sessionRef: SessionRef, opts?: Parameters<SurfaceAdapter["startTyping"]>[1]) {
    const started = await this.adapter.startTyping(sessionRef, opts);
    requireOperationResult(this.descriptorPlatform, started, "startTyping", sessionRef.channelId);
    if (started.isErr()) {
      return Result.err(started.error);
    }
    return Result.ok({
      stop: async () => {
        const stopped = await started.value.stop();
        requireOperationResult(
          this.descriptorPlatform,
          stopped,
          "startTyping.stop",
          sessionRef.channelId,
        );
        return stopped;
      },
    });
  }

  async prepareSendMsg(
    sessionRef: SessionRef,
    input: Parameters<SurfaceAdapter["prepareSendMsg"]>[1],
    opts?: Parameters<SurfaceAdapter["prepareSendMsg"]>[2],
  ) {
    const prepared = await this.adapter.prepareSendMsg(sessionRef, input, opts);
    requireOperationResult(
      this.descriptorPlatform,
      prepared,
      "prepareSendMsg",
      sessionRef.channelId,
    );
    return prepared;
  }

  async sendToolMsg(
    sessionRef: SessionRef,
    content: Parameters<SurfaceAdapter["sendMsg"]>[1],
    opts?: Parameters<SurfaceAdapter["sendMsg"]>[2],
  ): Promise<SurfaceOperationResult<SurfaceToolSendResult>> {
    if (!this.adapter.sendToolMsg)
      return (await this.sendMsg(sessionRef, content, opts)).map((ref) => ({
        status: "sent",
        ref,
      }));
    const sent = await this.adapter.sendToolMsg(sessionRef, content, opts);
    requireOperationResult(
      this.descriptorPlatform,
      sent,
      "sendToolMsg",
      sessionRef.channelId,
      (value) => {
        if (value.status === "sent")
          requireProducedMsgRef(
            this.descriptorPlatform,
            value.ref,
            "sendToolMsg.result",
            sessionRef.channelId,
          );
      },
    );
    return sent;
  }

  async sendMsg(
    sessionRef: SessionRef,
    content: Parameters<SurfaceAdapter["sendMsg"]>[1],
    opts?: Parameters<SurfaceAdapter["sendMsg"]>[2],
  ) {
    const sent = await this.adapter.sendMsg(sessionRef, content, opts);
    requireOperationResult(
      this.descriptorPlatform,
      sent,
      "sendMsg",
      sessionRef.channelId,
      (value) => {
        requireProducedMsgRef(
          this.descriptorPlatform,
          value,
          "sendMsg.result",
          sessionRef.channelId,
        );
      },
    );
    return sent;
  }

  async readMsg(msgRef: MsgRef) {
    const read = await this.adapter.readMsg(msgRef);
    requireOperationResult(this.descriptorPlatform, read, "readMsg", msgRef.channelId, (value) => {
      if (!value) return;
      requireProducedMessage(this.descriptorPlatform, value, "readMsg.result", msgRef.channelId);
    });
    return read;
  }

  async listMsg(sessionRef: SessionRef, opts?: Parameters<SurfaceAdapter["listMsg"]>[1]) {
    const listed = await this.adapter.listMsg(sessionRef, opts);
    requireOperationResult(
      this.descriptorPlatform,
      listed,
      "listMsg",
      sessionRef.channelId,
      (value) => {
        requireProducedMessages(
          this.descriptorPlatform,
          value,
          "listMsg.result",
          sessionRef.channelId,
        );
      },
    );
    return listed;
  }

  async findCard(
    sessionRef: SessionRef,
    options: FindCardOptions,
  ): Promise<SurfaceOperationResult<MsgRef | null>> {
    if (!this.adapter.findCard) return Result.ok(null);
    const found = await this.adapter.findCard(sessionRef, options);
    requireOperationResult(
      this.descriptorPlatform,
      found,
      "findCard",
      sessionRef.channelId,
      (ref) => {
        if (!ref) return;
        requireProducedMsgRef(
          this.descriptorPlatform,
          ref,
          "findCard.result",
          sessionRef.channelId,
        );
      },
    );
    return found;
  }

  async editMsg(msgRef: MsgRef, content: Parameters<SurfaceAdapter["editMsg"]>[1]) {
    const edited = await this.adapter.editMsg(msgRef, content);
    requireOperationResult(this.descriptorPlatform, edited, "editMsg", msgRef.channelId);
    return edited;
  }

  async deleteMsg(msgRef: MsgRef, mayStillWrite?: () => boolean) {
    const deleted = await this.adapter.deleteMsg(msgRef, mayStillWrite);
    requireOperationResult(this.descriptorPlatform, deleted, "deleteMsg", msgRef.channelId);
    return deleted;
  }

  async getReplyContext(msgRef: MsgRef, opts?: Parameters<SurfaceAdapter["getReplyContext"]>[1]) {
    const context = await this.adapter.getReplyContext(msgRef, opts);
    requireOperationResult(
      this.descriptorPlatform,
      context,
      "getReplyContext",
      msgRef.channelId,
      (value) => {
        requireProducedMessages(
          this.descriptorPlatform,
          value,
          "getReplyContext.result",
          msgRef.channelId,
        );
      },
    );
    return context;
  }

  async planReplyChain(msgRef: MsgRef, opts?: Parameters<SurfaceAdapter["planReplyChain"]>[1]) {
    const planned = await this.adapter.planReplyChain(msgRef, opts);
    requireOperationResult(
      this.descriptorPlatform,
      planned,
      "planReplyChain",
      msgRef.channelId,
      (value) => {
        for (const [index, ref] of value.entries()) {
          requireProducedMsgRef(
            this.descriptorPlatform,
            ref,
            `planReplyChain.result[${index}]`,
            msgRef.channelId,
          );
        }
      },
    );
    return planned;
  }

  async planMergeBlockEndingAt(
    msgRef: MsgRef,
    opts?: Parameters<SurfaceAdapter["planMergeBlockEndingAt"]>[1],
  ) {
    const planned = await this.adapter.planMergeBlockEndingAt(msgRef, opts);
    requireOperationResult(
      this.descriptorPlatform,
      planned,
      "planMergeBlockEndingAt",
      msgRef.channelId,
      (value) => {
        for (const [index, ref] of value.entries()) {
          requireProducedMsgRef(
            this.descriptorPlatform,
            ref,
            `planMergeBlockEndingAt.result[${index}]`,
            msgRef.channelId,
          );
        }
      },
    );
    return planned;
  }

  async addReaction(msgRef: MsgRef, reaction: string) {
    const added = await this.adapter.addReaction(msgRef, reaction);
    requireOperationResult(this.descriptorPlatform, added, "addReaction", msgRef.channelId);
    return added;
  }

  async removeReaction(msgRef: MsgRef, reaction: string) {
    const removed = await this.adapter.removeReaction(msgRef, reaction);
    requireOperationResult(this.descriptorPlatform, removed, "removeReaction", msgRef.channelId);
    return removed;
  }

  async listReactions(msgRef: MsgRef) {
    const listed = await this.adapter.listReactions(msgRef);
    requireOperationResult(this.descriptorPlatform, listed, "listReactions", msgRef.channelId);
    return listed;
  }

  async listReactionDetails(msgRef: MsgRef) {
    const listed = await this.adapter.listReactionDetails(msgRef);
    requireOperationResult(
      this.descriptorPlatform,
      listed,
      "listReactionDetails",
      msgRef.channelId,
    );
    return listed;
  }
}

export function createDescriptorBoundSurfaceAdapter(
  descriptorPlatform: RegisteredSurfacePlatform,
  adapter: SurfaceAdapter,
): SurfaceAdapter {
  if (GUARDED_ADAPTERS.get(adapter) === descriptorPlatform) return adapter;
  const guarded = new DescriptorBoundSurfaceAdapter(descriptorPlatform, adapter);
  if (hasCacheBurstProvider(adapter)) {
    Object.defineProperty(guarded, "burstCache", {
      value: (input: Parameters<SurfaceCacheBurstProvider["burstCache"]>[0]) =>
        adapter.burstCache(input),
    });
  }
  if (hasRequestReadScopeProvider(adapter)) {
    Object.defineProperty(guarded, "withRequestReadScope", {
      value: <T>(run: () => Promise<T>) =>
        (adapter as SurfaceAdapter & SurfaceRequestReadScopeProvider).withRequestReadScope(run),
    });
  }
  if (hasSurfaceChannelScopeResolver(adapter)) {
    Object.defineProperty(guarded, "fetchChannelScope", {
      value: (channelId: string) => adapter.fetchChannelScope(channelId),
    });
  }
  GUARDED_ADAPTERS.set(guarded, descriptorPlatform);
  return guarded;
}

export function requireDescriptorBoundAdapterEvent(
  descriptorPlatform: RegisteredSurfacePlatform,
  event: AdapterEvent,
): void {
  requirePlatform({
    descriptorPlatform,
    contract: `${event.type}.platform`,
    producedPlatform: event.platform,
  });
  switch (event.type) {
    case "adapter.message.created":
    case "adapter.message.updated":
      requireProducedMessage(
        descriptorPlatform,
        event.message,
        event.type,
        event.message.session.channelId,
      );
      return;
    case "adapter.message.deleted":
    case "adapter.reaction.added":
    case "adapter.reaction.removed":
      requireProducedSessionRef(descriptorPlatform, event.session, `${event.type}.session`);
      requireProducedMsgRef(
        descriptorPlatform,
        event.messageRef,
        `${event.type}.messageRef`,
        event.session.channelId,
      );
      return;
    case "adapter.action.invoked":
      requireProducedMsgRef(descriptorPlatform, event.messageRef, `${event.type}.messageRef`);
      return;
    case "adapter.request.cancel":
    case "adapter.command.invoked":
      return;
  }
}

export function createDescriptorBoundSurfaceEventSource(
  descriptorPlatform: RegisteredSurfacePlatform,
  eventSource: SurfaceAdapterEventSource,
): SurfaceAdapterEventSource {
  return {
    subscribe: (handler) =>
      eventSource.subscribe((event) => {
        requireDescriptorBoundAdapterEvent(descriptorPlatform, event);
        return handler(event);
      }),
  };
}

export function createDescriptorBoundWorkflowProgressPort<P extends RegisteredSurfacePlatform>(
  descriptorPlatform: P,
  port: SurfaceWorkflowProgressPort<P>,
): SurfaceWorkflowProgressPort<P> {
  const { findCard } = port;
  return {
    ...port,
    ...(findCard
      ? {
          findCard: async (channelId, options) => {
            const found = await findCard(channelId, options);
            return found.tap((ref) => {
              if (!ref) return;
              requireProducedMsgRef(
                descriptorPlatform,
                ref,
                "workflowProgress.findCard.result",
                channelId,
              );
            });
          },
        }
      : {}),
    send: async (input) => {
      const sent = await port.send(input);
      if (sent.isErr()) {
        if (sent.error.kind !== "created") return sent;
        requireProducedMsgRef(
          descriptorPlatform,
          sent.error.ref,
          "workflowProgress.send.error.created",
          input.channelId,
        );
        return sent;
      }
      requireProducedMsgRef(
        descriptorPlatform,
        sent.value,
        "workflowProgress.send.result",
        input.channelId,
      );
      return sent;
    },
  };
}

export function requireSurfaceRelayPolicyRefs<P extends RegisteredSurfacePlatform>(
  descriptorPlatform: P,
  policy: SurfaceRelayPolicy<P>,
): SurfaceRelayPolicy<P> {
  return {
    refs: {
      createSessionRef: (sessionId) => {
        const ref = policy.refs.createSessionRef(sessionId);
        requireProducedSessionRef(
          descriptorPlatform,
          ref,
          "relay.refs.createSessionRef",
          sessionId,
        );
        return ref;
      },
      resolveInitialReplyTarget: (input) => {
        const resolved = policy.refs.resolveInitialReplyTarget(input);
        if (resolved.kind === "target") {
          requireProducedMsgRef(
            descriptorPlatform,
            resolved.ref,
            "relay.refs.resolveInitialReplyTarget",
            input.sessionId,
          );
        }
        return resolved;
      },
      decodeReanchorTarget: (input) => {
        const decoded = policy.refs.decodeReanchorTarget(input);
        if (decoded.isErr()) return decoded;
        requireProducedMsgRef(
          descriptorPlatform,
          decoded.value,
          "relay.refs.decodeReanchorTarget",
          input.expectedSessionId,
        );
        return decoded;
      },
    },
    ...(policy.finalization ? { finalization: policy.finalization } : {}),
  };
}
