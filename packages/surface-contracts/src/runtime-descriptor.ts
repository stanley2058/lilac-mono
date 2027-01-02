import type { AdapterPlatform, SurfaceMsgRef } from "@stanley2058/lilac-event-bus";
import type { WorkflowCard } from "@stanley2058/lilac-client-protocol";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import type {
  FindCardOptions,
  SurfaceAdapter,
  SurfaceOperationError,
  SurfaceOperationResult,
} from "./adapter";
import type {
  ContentOpts,
  MsgRef,
  MsgRefFor,
  RegisteredSurfacePlatform,
  SessionRefFor,
} from "./types";
import {
  createDescriptorBoundSurfaceAdapter,
  createDescriptorBoundWorkflowProgressPort,
} from "./produced-ref-guard";
import type { SurfaceProtocolRouting } from "./protocol";
import type { RegisteredSurfaceQuestionPort, SurfaceQuestionPort } from "./question";
import type { SurfaceThreadControlPort } from "./thread-control";

export {
  SurfaceRefInvalid,
  SurfaceReplyTargetInvalid,
  type ReplyTargetResolution,
} from "./protocol";
import type { ReplyTargetResolution, SurfaceRefInvalid } from "./protocol";

export type { MsgRefFor, RegisteredSurfacePlatform, SessionRefFor } from "./types";

export interface SurfaceLifecycleHandle {
  stop(): Promise<void>;
}

export interface SurfaceLifecyclePort<H extends SurfaceLifecycleHandle> {
  start(): Promise<H>;
}

export type SurfaceAdapterIngressHandle<P extends RegisteredSurfacePlatform> =
  SurfaceLifecycleHandle & {
    readonly platform: P;
  };

export interface SurfaceAdapterIngress<
  P extends RegisteredSurfacePlatform,
> extends SurfaceLifecyclePort<SurfaceAdapterIngressHandle<P>> {}

export type SurfaceRequestIngressHandle = SurfaceLifecycleHandle;

export interface SurfaceRequestIngress extends SurfaceLifecyclePort<SurfaceRequestIngressHandle> {}

export interface SurfaceRelayHandle<
  P extends RegisteredSurfacePlatform,
> extends SurfaceLifecycleHandle {
  readonly platform: P;
  beginDrain(options: { readonly deadlineMs: number }): Promise<void>;
}

export interface SurfaceRelayLifecyclePort<
  P extends RegisteredSurfacePlatform,
> extends SurfaceLifecyclePort<SurfaceRelayHandle<P>> {
  readonly platform: P;
}

export type SurfaceRelayRefs<P extends RegisteredSurfacePlatform> = {
  createSessionRef(sessionId: string): SessionRefFor<P>;
  resolveInitialReplyTarget(input: {
    readonly requestId: string;
    readonly sessionId: string;
  }): ReplyTargetResolution<MsgRefFor<P>>;
  decodeReanchorTarget(input: {
    readonly ref: SurfaceMsgRef;
    readonly expectedSessionId: string;
  }): ResultType<MsgRefFor<P>, SurfaceRefInvalid>;
};

export class SurfaceIngressAcknowledgementCleanupFailed extends TaggedError(
  "SurfaceIngressAcknowledgementCleanupFailed",
)<{
  readonly cause: {
    readonly errorTag: string;
    readonly errorMessage: string;
  };
  readonly message: string;
}> {}

export type SurfaceRelayFinalization<P extends RegisteredSurfacePlatform> = {
  isFinalResponseSuperseded?(input: {
    readonly requestId: string;
    readonly sessionId: string;
  }): boolean;
  clearIngressAcknowledgement?(input: {
    readonly requestId: string;
    readonly sessionId: string;
  }): Promise<ResultType<void, SurfaceIngressAcknowledgementCleanupFailed>>;
  cleanupSkippedOutput?(input: {
    readonly ref: MsgRefFor<P>;
    readonly mayStillWrite?: () => boolean;
  }): Promise<void>;
};

export type SurfaceRelayPolicy<P extends RegisteredSurfacePlatform> = {
  readonly refs: SurfaceRelayRefs<P>;
  readonly finalization?: SurfaceRelayFinalization<P>;
};

export type SurfaceRelayDescriptor<P extends RegisteredSurfacePlatform> = {
  readonly lifecycle: SurfaceRelayLifecyclePort<P>;
} & SurfaceRelayPolicy<P>;

type WorkflowProgressOperationFailureBase = {
  readonly operation: "check-message" | "send" | "edit";
  readonly message: string;
};

export type WorkflowProgressOperationFailureFields = WorkflowProgressOperationFailureBase &
  (
    | {
        readonly disposition: "permanent";
        readonly reason:
          | "unsupported"
          | "invalid-input"
          | "platform-mismatch"
          | "session-mismatch"
          | "not-found"
          | "partial-outcome";
        readonly retryAfterMs?: never;
      }
    | {
        readonly disposition: "retryable";
        readonly reason: "rate-limited";
        readonly retryAfterMs?: number;
      }
    | {
        readonly disposition: "retryable";
        readonly reason: "permission-denied" | "unavailable";
        readonly retryAfterMs?: never;
      }
  );

class WorkflowProgressPermanentOperationFailed extends TaggedError(
  "WorkflowProgressOperationFailed",
)<Extract<WorkflowProgressOperationFailureFields, { readonly disposition: "permanent" }>> {}

class WorkflowProgressRateLimitedOperationFailed extends TaggedError(
  "WorkflowProgressOperationFailed",
)<Extract<WorkflowProgressOperationFailureFields, { readonly reason: "rate-limited" }>> {}

class WorkflowProgressRetryableOperationFailed extends TaggedError(
  "WorkflowProgressOperationFailed",
)<
  Extract<
    WorkflowProgressOperationFailureFields,
    { readonly reason: "permission-denied" | "unavailable" }
  >
> {}

export type WorkflowProgressOperationFailed =
  | WorkflowProgressPermanentOperationFailed
  | WorkflowProgressRateLimitedOperationFailed
  | WorkflowProgressRetryableOperationFailed;

function workflowProgressOperationFailure(
  operation: WorkflowProgressOperationFailed["operation"],
  error: SurfaceOperationError,
): WorkflowProgressOperationFailed {
  switch (error._tag) {
    case "SurfaceOperationUnsupported":
      return new WorkflowProgressPermanentOperationFailed({
        operation,
        disposition: "permanent",
        reason: "unsupported",
        message: error.message,
      });
    case "SurfaceInvalidInput":
      return new WorkflowProgressPermanentOperationFailed({
        operation,
        disposition: "permanent",
        reason: "invalid-input",
        message: error.message,
      });
    case "SurfacePlatformMismatch":
      return new WorkflowProgressPermanentOperationFailed({
        operation,
        disposition: "permanent",
        reason: "platform-mismatch",
        message: error.message,
      });
    case "SurfaceSessionMismatch":
      return new WorkflowProgressPermanentOperationFailed({
        operation,
        disposition: "permanent",
        reason: "session-mismatch",
        message: error.message,
      });
    case "SurfaceMessageNotFound":
      return new WorkflowProgressPermanentOperationFailed({
        operation,
        disposition: "permanent",
        reason: "not-found",
        message: error.message,
      });
    case "SurfacePermissionDenied":
      return new WorkflowProgressRetryableOperationFailed({
        operation,
        disposition: "retryable",
        reason: "permission-denied",
        message: error.message,
      });
    case "SurfaceRateLimited":
      return new WorkflowProgressRateLimitedOperationFailed({
        operation,
        disposition: "retryable",
        reason: "rate-limited",
        ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
        message: error.message,
      });
    case "SurfaceUnavailable":
      return new WorkflowProgressRetryableOperationFailed({
        operation,
        disposition: "retryable",
        reason: "unavailable",
        message: error.message,
      });
    case "SurfaceOperationPartiallyCompleted":
      return new WorkflowProgressPermanentOperationFailed({
        operation,
        disposition: "permanent",
        reason: "partial-outcome",
        message: error.message,
      });
  }
}

export type WorkflowProgressCheckFailure = {
  readonly kind: "failed";
  readonly error: WorkflowProgressOperationFailed;
};

export type WorkflowProgressSendFailure<P extends RegisteredSurfacePlatform> =
  | { readonly kind: "created"; readonly ref: MsgRefFor<P> }
  | { readonly kind: "failed"; readonly error: WorkflowProgressOperationFailed };

export type WorkflowProgressEditFailure =
  | { readonly kind: "not-found" }
  | { readonly kind: "failed"; readonly error: WorkflowProgressOperationFailed };

export type WorkflowProgressMessageTarget = {
  readonly channelId: string;
  readonly messageId: string;
};

/** Surfaces that render structured cards use `workflow`; others use the text. */
export type WorkflowProgressContent = ContentOpts & { readonly workflow?: WorkflowCard };

export type WorkflowProgressSendInput = {
  readonly channelId: string;
  readonly content: WorkflowProgressContent;
  readonly replyToMessageId?: string;
  readonly silent?: boolean;
  /** See `SendOpts.cardKey`. */
  readonly cardKey?: string;
  /** See `SendOpts.cardKeySince`. */
  readonly cardKeySince?: number;
};

export type SurfaceWorkflowProgressPort<P extends RegisteredSurfacePlatform> = {
  readonly configurationRevision: string;
  checkMessage(
    target: WorkflowProgressMessageTarget,
  ): Promise<ResultType<"found" | "missing", WorkflowProgressCheckFailure>>;
  /** See `SurfaceAdapter.findCard`. */
  findCard?(
    channelId: string,
    options: FindCardOptions,
  ): Promise<ResultType<MsgRefFor<P> | null, WorkflowProgressCheckFailure>>;
  send(
    input: WorkflowProgressSendInput,
  ): Promise<ResultType<MsgRefFor<P>, WorkflowProgressSendFailure<P>>>;
  edit(
    target: WorkflowProgressMessageTarget,
    content: WorkflowProgressContent,
  ): Promise<ResultType<void, WorkflowProgressEditFailure>>;
};

type SurfaceWorkflowProgressPortOptions<P extends RegisteredSurfacePlatform> = {
  readonly configurationRevision: string;
  readonly withAdapter: <T>(
    channelId: string,
    effect: (adapter: SurfaceAdapter) => Promise<SurfaceOperationResult<T>>,
  ) => Promise<SurfaceOperationResult<T>>;
  readonly sessionRef: (channelId: string) => SessionRefFor<P>;
  readonly messageRef: (target: WorkflowProgressMessageTarget) => MsgRefFor<P>;
  readonly prepareSend?: (input: WorkflowProgressSendInput) => Promise<WorkflowProgressSendInput>;
  readonly prepareEditContent?: (content: WorkflowProgressContent) => WorkflowProgressContent;
};

export function createSurfaceWorkflowProgressPort<P extends RegisteredSurfacePlatform>(
  options: SurfaceWorkflowProgressPortOptions<P>,
): SurfaceWorkflowProgressPort<P> {
  const { configurationRevision, withAdapter, sessionRef, messageRef } = options;
  const failed = (
    operation: WorkflowProgressOperationFailed["operation"],
    error: SurfaceOperationError,
  ): WorkflowProgressCheckFailure => ({
    kind: "failed",
    error: workflowProgressOperationFailure(operation, error),
  });
  return {
    configurationRevision,
    checkMessage: async (target) => {
      const checked = await withAdapter(target.channelId, (adapter) =>
        adapter.readMsg(messageRef(target)),
      );
      return checked.match<ResultType<"found" | "missing", WorkflowProgressCheckFailure>>({
        ok: (message) => Result.ok(message ? "found" : "missing"),
        err: (error) =>
          error._tag === "SurfaceMessageNotFound"
            ? Result.ok("missing")
            : Result.err(failed("check-message", error)),
      });
    },
    findCard: async (channelId, search) => {
      const found = await withAdapter<MsgRef | null>(
        channelId,
        async (adapter) =>
          (await adapter.findCard?.(sessionRef(channelId), search)) ?? Result.ok(null),
      );
      return found
        .map((ref) => ref && messageRef(ref))
        .mapError((error) => failed("check-message", error));
    },
    send: async (requested) => {
      const input = options.prepareSend ? await options.prepareSend(requested) : requested;
      const { cardKey, cardKeySince, channelId, replyToMessageId, silent } = input;
      const session = sessionRef(channelId);
      const sent = await withAdapter(channelId, (adapter) =>
        adapter.sendMsg(session, input.content, {
          silent,
          ...(cardKey === undefined ? {} : { cardKey }),
          ...(cardKeySince === undefined ? {} : { cardKeySince }),
          ...(replyToMessageId
            ? { replyTo: messageRef({ channelId, messageId: replyToMessageId }) }
            : {}),
        }),
      );
      return sent.match<ResultType<MsgRefFor<P>, WorkflowProgressSendFailure<P>>>({
        ok: (ref) => Result.ok(messageRef(ref)),
        err: (error) =>
          error._tag === "SurfaceOperationPartiallyCompleted" &&
          error.created.platform === session.platform
            ? Result.err({ kind: "created", ref: messageRef(error.created) })
            : Result.err(failed("send", error)),
      });
    },
    edit: async (target, content) => {
      const edited = await withAdapter(target.channelId, (adapter) =>
        adapter.editMsg(messageRef(target), options.prepareEditContent?.(content) ?? content),
      );
      return edited.match<ResultType<void, WorkflowProgressEditFailure>>({
        ok: () => Result.ok(undefined),
        err: (error) =>
          error._tag === "SurfaceMessageNotFound"
            ? Result.err({ kind: "not-found" })
            : Result.err(failed("edit", error)),
      });
    },
  };
}

export type RegisteredSurfaceWorkflowProgressPort =
  SurfaceWorkflowProgressPort<RegisteredSurfacePlatform>;

export type SurfaceWorkflowProgressRegistration<P extends RegisteredSurfacePlatform> = {
  readonly platform: P;
  readonly protocol: SurfaceProtocolRouting<P>;
  readonly port: SurfaceWorkflowProgressPort<P>;
};

export type RegisteredSurfaceWorkflowProgressRegistration = {
  [P in RegisteredSurfacePlatform]: SurfaceWorkflowProgressRegistration<P>;
}[RegisteredSurfacePlatform];

export type SurfaceRuntimeHealthCheck = {
  readonly name: string;
  readonly ok: boolean;
  readonly impact?: "live" | "ready";
  readonly reason?: string;
  readonly details?: object;
};

export type SurfaceRuntimeHealthContribution = {
  readonly checks: readonly SurfaceRuntimeHealthCheck[];
  readonly info: object;
  readonly memoryDiagnostics?: object;
};

export type SurfaceRuntimeHealthPort = {
  getContribution(input: {
    readonly now: number;
    readonly runtimeFullyStarted: boolean;
    readonly includeMemoryDiagnostics: boolean;
  }): SurfaceRuntimeHealthContribution | Promise<SurfaceRuntimeHealthContribution>;
};

export type SurfaceRuntimeDescriptor<P extends RegisteredSurfacePlatform> = {
  readonly protocol: SurfaceProtocolRouting<P>;
  readonly adapter: SurfaceAdapter;
  readonly adapterIngress?: SurfaceAdapterIngress<P>;
  readonly requestIngress?: SurfaceRequestIngress;
  readonly health?: SurfaceRuntimeHealthPort;
  readonly createRelay?: (guardedAdapter: SurfaceAdapter) => SurfaceRelayDescriptor<P>;
  readonly createWorkflowProgress?: (
    guardedAdapter: SurfaceAdapter,
  ) => SurfaceWorkflowProgressPort<P>;
  readonly createQuestion?: (guardedAdapter: SurfaceAdapter) => SurfaceQuestionPort<P>;
  readonly createThreadControl?: (guardedAdapter: SurfaceAdapter) => SurfaceThreadControlPort;
};

export type RegisteredSurfaceRuntimeDescriptor = {
  [P in RegisteredSurfacePlatform]: SurfaceRuntimeDescriptor<P>;
}[RegisteredSurfacePlatform];

export type BoundSurfaceRuntimeDescriptor<P extends RegisteredSurfacePlatform> = {
  readonly platform: P;
  readonly protocol: SurfaceProtocolRouting<P>;
  readonly adapter: SurfaceAdapter;
  readonly adapterIngress?: SurfaceAdapterIngress<P>;
  readonly requestIngress?: SurfaceRequestIngress;
  readonly health?: SurfaceRuntimeHealthPort;
  readonly relay?: SurfaceRelayDescriptor<P>;
  readonly workflowProgress?: SurfaceWorkflowProgressPort<P>;
  readonly question?: SurfaceQuestionPort<P>;
  readonly threadControl?: SurfaceThreadControlPort;
};

export type RegisteredBoundSurfaceRuntimeDescriptor = {
  [P in RegisteredSurfacePlatform]: BoundSurfaceRuntimeDescriptor<P>;
}[RegisteredSurfacePlatform];

type ResolvedSurfaceDescriptor<T> = T extends RegisteredBoundSurfaceRuntimeDescriptor
  ? Pick<T, "platform" | "protocol" | "adapter">
  : never;

type ResolvedSurfaceProtocolDescriptor<T> = T extends RegisteredBoundSurfaceRuntimeDescriptor
  ? Pick<T, "platform" | "protocol">
  : never;

export type ResolvedSurfaceAdapter =
  ResolvedSurfaceDescriptor<RegisteredBoundSurfaceRuntimeDescriptor>;

export type ResolvedSurfaceProtocol =
  ResolvedSurfaceProtocolDescriptor<RegisteredBoundSurfaceRuntimeDescriptor>;

export type ResolvedSurfaceQuestion = {
  [P in RegisteredSurfacePlatform]: {
    readonly platform: P;
    readonly protocol: SurfaceProtocolRouting<P>;
    readonly question: SurfaceQuestionPort<P>;
  };
}[RegisteredSurfacePlatform];

export type SurfaceProtocolResolver = {
  resolve(platform: AdapterPlatform): ResolvedSurfaceProtocol | null;
};

export type SurfaceAdapterResolver = {
  registeredPlatforms(): readonly RegisteredSurfacePlatform[];
  resolve(platform: AdapterPlatform): ResolvedSurfaceAdapter | null;
};

export type SurfaceThreadControlResolver = {
  resolve(platform: AdapterPlatform): SurfaceThreadControlPort | null;
};

export type SurfaceQuestionResolver = {
  entries(): readonly ResolvedSurfaceQuestion[];
  resolve(platform: AdapterPlatform): ResolvedSurfaceQuestion | null;
};

export class SurfaceRuntimeRegistrationDuplicate extends TaggedError(
  "SurfaceRuntimeRegistrationDuplicate",
)<{
  readonly platform: RegisteredSurfacePlatform;
  readonly message: string;
}> {}

function bindRuntimeDescriptor(
  descriptor: RegisteredSurfaceRuntimeDescriptor,
): RegisteredBoundSurfaceRuntimeDescriptor {
  const platform = descriptor.protocol.platform;
  const adapter = createDescriptorBoundSurfaceAdapter(platform, descriptor.adapter);
  const workflowProgress = descriptor.createWorkflowProgress?.(adapter);
  const question = descriptor.createQuestion?.(adapter);
  const threadControl = descriptor.createThreadControl?.(adapter);
  return {
    platform,
    protocol: descriptor.protocol,
    adapter,
    ...(descriptor.adapterIngress ? { adapterIngress: descriptor.adapterIngress } : {}),
    ...(descriptor.requestIngress ? { requestIngress: descriptor.requestIngress } : {}),
    ...(descriptor.health ? { health: descriptor.health } : {}),
    ...(descriptor.createRelay ? { relay: descriptor.createRelay(adapter) } : {}),
    ...(workflowProgress
      ? {
          workflowProgress: createDescriptorBoundWorkflowProgressPort(
            platform,
            workflowProgress as RegisteredSurfaceWorkflowProgressPort,
          ),
        }
      : {}),
    ...(question ? { question } : {}),
    ...(threadControl ? { threadControl } : {}),
  } as RegisteredBoundSurfaceRuntimeDescriptor;
}

export class SurfaceRuntimeRegistry {
  readonly #descriptors: readonly RegisteredBoundSurfaceRuntimeDescriptor[];
  readonly #byPlatform: ReadonlyMap<AdapterPlatform, RegisteredBoundSurfaceRuntimeDescriptor>;

  private constructor(descriptors: readonly RegisteredBoundSurfaceRuntimeDescriptor[]) {
    this.#descriptors = descriptors;
    this.#byPlatform = new Map<AdapterPlatform, RegisteredBoundSurfaceRuntimeDescriptor>(
      descriptors.map((descriptor) => [descriptor.platform, descriptor]),
    );
  }

  static create(
    descriptors: readonly RegisteredSurfaceRuntimeDescriptor[],
  ): ResultType<SurfaceRuntimeRegistry, SurfaceRuntimeRegistrationDuplicate> {
    const platforms = new Set<RegisteredSurfacePlatform>();
    for (const descriptor of descriptors) {
      const platform = descriptor.protocol.platform;
      if (platforms.has(platform)) {
        return Result.err(
          new SurfaceRuntimeRegistrationDuplicate({
            platform,
            message: `Surface runtime already registered for platform '${platform}'`,
          }),
        );
      }
      platforms.add(platform);
    }
    return Result.ok(new SurfaceRuntimeRegistry(descriptors.map(bindRuntimeDescriptor)));
  }

  entries(): readonly RegisteredBoundSurfaceRuntimeDescriptor[] {
    return this.#descriptors;
  }

  adapterResolver(): SurfaceAdapterResolver {
    const registeredPlatforms = this.#descriptors.map((descriptor) => descriptor.platform);
    return {
      registeredPlatforms: () => registeredPlatforms,
      resolve: (platform) => {
        const descriptor = this.#byPlatform.get(platform);
        if (!descriptor) return null;
        return {
          platform: descriptor.platform,
          protocol: descriptor.protocol,
          adapter: descriptor.adapter,
        } as ResolvedSurfaceAdapter;
      },
    };
  }

  protocolResolver(): SurfaceProtocolResolver {
    return {
      resolve: (platform) => {
        const descriptor = this.#byPlatform.get(platform);
        if (!descriptor) return null;
        return {
          platform: descriptor.platform,
          protocol: descriptor.protocol,
        } as ResolvedSurfaceProtocol;
      },
    };
  }

  threadControlResolver(): SurfaceThreadControlResolver {
    return {
      resolve: (platform) => this.#byPlatform.get(platform)?.threadControl ?? null,
    };
  }

  questionResolver(): SurfaceQuestionResolver {
    const entries = this.#descriptors
      .filter(
        (
          descriptor,
        ): descriptor is RegisteredBoundSurfaceRuntimeDescriptor & {
          readonly question: RegisteredSurfaceQuestionPort;
        } => descriptor.question !== undefined,
      )
      .map(
        (descriptor) =>
          ({
            platform: descriptor.platform,
            protocol: descriptor.protocol,
            question: descriptor.question,
          }) as ResolvedSurfaceQuestion,
      );
    const byPlatform = new Map<AdapterPlatform, ResolvedSurfaceQuestion>(
      entries.map((entry) => [entry.platform, entry]),
    );
    return {
      entries: () => entries,
      resolve: (platform) => byPlatform.get(platform) ?? null,
    };
  }

  async validateAdapterPlatforms(): Promise<void> {
    for (const descriptor of this.#descriptors) {
      await descriptor.adapter.getSelf();
    }
  }
}
