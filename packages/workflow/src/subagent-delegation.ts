import type { ModelMessage } from "ai";
import type { z } from "zod";
import type { AdapterPlatform } from "@stanley2058/lilac-event-bus";
import type {
  subagentTerminalStatusSchema,
  SubagentMode,
  SubagentProfile,
} from "@stanley2058/lilac-coding-tools/schemas";
import type { JSONObject, ModelReasoningEffort } from "@stanley2058/lilac-utils";

import { getBuiltinSurfaceProtocol } from "@stanley2058/lilac-surface-contracts/builtin-surface-protocols";
import type { SurfaceProtocolRouting } from "@stanley2058/lilac-surface-contracts/protocol";
import type {
  AuthenticatedSurfaceOrigin,
  AuthenticatedSurfaceOriginFor,
  RegisteredSurfacePlatform,
  SurfacePrincipal,
} from "@stanley2058/lilac-surface-contracts/types";

export type SubagentRequestContext = {
  requestId: string;
  sessionId: string;
  requestClient: string;
  subagentDepth?: number | string;
  subagentProfile?: string;
  requestInitiator?: SurfacePrincipal;
  requestInitiatorSessionId?: string;
};

function createAuthenticatedSurfaceOrigin<P extends RegisteredSurfacePlatform>(
  protocol: SurfaceProtocolRouting<P>,
  userId: string,
  sessionId: string,
): AuthenticatedSurfaceOriginFor<P> {
  return {
    platform: protocol.platform,
    userId,
    sessionRef: protocol.refs.createSessionRef(sessionId),
  };
}

function toAdapterPlatform(value: string): AdapterPlatform {
  switch (value) {
    case "discord":
    case "github":
    case "whatsapp":
    case "slack":
    case "telegram":
    case "web":
    case "unknown":
      return value;
    default:
      return "unknown";
  }
}

function buildDelegatedTaskPrompt(task: string): ModelMessage {
  return {
    role: "user",
    content: task,
  };
}

export type SubagentDelegationRegistration = {
  mode: SubagentMode;
  profile: SubagentProfile;
  sessionName: string;
  stableNamedContinuation: true;
  task: string;
  title?: string;
  idleTimeoutMs: number;
  depth: number;
  parentRequestId: string;
  parentSessionId: string;
  parentRequestClient: string;
  parentToolCallId: string;
  childRequestId: string;
  childSessionId: string;
  parentHeaders: {
    request_id: string;
    session_id: string;
    request_client: AdapterPlatform;
  };
  childHeaders: {
    request_id: string;
    session_id: string;
    request_client: "unknown";
    parent_request_id: string;
    parent_tool_call_id: string;
    subagent_profile: SubagentProfile;
    subagent_depth: string;
  };
  initialMessages: ModelMessage[];
  modelOverride?: string;
  reasoningOverride?: ModelReasoningEffort;
  /** Not yet validated against the child model's provider. */
  providerOptionsOverride?: JSONObject;
  authenticatedOrigin?: AuthenticatedSurfaceOrigin;
};

export function buildSubagentDelegationRegistration(input: {
  readonly ctx: SubagentRequestContext;
  readonly toolCallId: string;
  readonly mode: SubagentMode;
  readonly profile: SubagentProfile;
  readonly sessionName: string;
  readonly task: string;
  readonly title?: string;
  readonly idleTimeoutMs: number;
  readonly depth: number;
  readonly modelOverride?: string;
  readonly reasoningOverride?: ModelReasoningEffort;
  readonly providerOptionsOverride?: JSONObject;
  /** A stable child request ID for a keyed follow-up; otherwise each assignment gets a new one. */
  readonly childRequestId?: string;
}): SubagentDelegationRegistration {
  const { ctx, toolCallId, profile, sessionName } = input;
  const childRequestId = input.childRequestId ?? `sub:${ctx.requestId}:${crypto.randomUUID()}`;
  const childSessionId = `sub:${ctx.sessionId}:named:${sessionName}`;
  let authenticatedOrigin: AuthenticatedSurfaceOrigin | undefined;
  if (ctx.requestInitiator && ctx.requestInitiatorSessionId) {
    const protocol = getBuiltinSurfaceProtocol(ctx.requestInitiator.platform);
    authenticatedOrigin = createAuthenticatedSurfaceOrigin(
      protocol,
      ctx.requestInitiator.userId,
      ctx.requestInitiatorSessionId,
    );
  }
  return {
    mode: input.mode,
    profile,
    sessionName,
    stableNamedContinuation: true,
    task: input.task,
    title: input.title,
    idleTimeoutMs: input.idleTimeoutMs,
    depth: input.depth,
    parentRequestId: ctx.requestId,
    parentSessionId: ctx.sessionId,
    parentRequestClient: ctx.requestClient,
    parentToolCallId: toolCallId,
    childRequestId,
    childSessionId,
    parentHeaders: {
      request_id: ctx.requestId,
      session_id: ctx.sessionId,
      request_client: toAdapterPlatform(ctx.requestClient),
    },
    childHeaders: {
      request_id: childRequestId,
      session_id: childSessionId,
      request_client: "unknown",
      parent_request_id: ctx.requestId,
      parent_tool_call_id: toolCallId,
      subagent_profile: profile,
      subagent_depth: String(input.depth),
    },
    initialMessages: [buildDelegatedTaskPrompt(input.task)],
    ...(authenticatedOrigin ? { authenticatedOrigin } : {}),
    modelOverride: input.modelOverride,
    reasoningOverride: input.reasoningOverride,
    ...(input.providerOptionsOverride
      ? { providerOptionsOverride: input.providerOptionsOverride }
      : {}),
  };
}

export type TrustedSubagentDelegationRegistration = SubagentDelegationRegistration & {
  projectRoot: string;
  // Heartbeat has no surface principal; null preserves its authority through workflow recovery.
  fallbackSurface: {
    platform: SurfacePrincipal["platform"];
    sessionId: string;
    userId: string;
  } | null;
};

export type SubagentDelegationOutcome = {
  status: z.infer<typeof subagentTerminalStatusSchema>;
  finalText: string;
  detail?: string;
};

export type SubagentDelegationHandle = {
  runId: string;
  completion: Promise<SubagentDelegationOutcome>;
  cancel(detail: string): Promise<void>;
};
