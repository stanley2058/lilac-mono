import type { z } from "zod";
import type {
  subagentTerminalStatusSchema,
  SubagentMode,
  SubagentProfile,
} from "@stanley2058/lilac-coding-tools/schemas";
import type { JSONObject, ModelReasoningEffort } from "@stanley2058/lilac-utils";

import type { SurfacePrincipal } from "@stanley2058/lilac-surface-contracts/types";
import { sha256 } from "./workflow-definition";
import { WORKFLOW_ID_MAX_CHARS } from "./workflow-domain";

export type SubagentRequestContext = {
  requestId: string;
  sessionId: string;
  requestClient: string;
  subagentDepth?: number | string;
  subagentProfile?: string;
  requestInitiator?: SurfacePrincipal;
  requestInitiatorSessionId?: string;
};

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
  parentToolCallId: string;
  childRequestId: string;
  childSessionId: string;
  modelOverride?: string;
  reasoningOverride?: ModelReasoningEffort;
  /** Not yet validated against the child model's provider. */
  providerOptionsOverride?: JSONObject;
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
}): SubagentDelegationRegistration {
  const { ctx, toolCallId, profile, sessionName } = input;
  const childRequestId = `sub:${ctx.requestId}:${crypto.randomUUID()}`;
  // Follow-ups must reproduce existing IDs, even when a deeper delegation needs a shorter ID.
  const namedId = `sub:${ctx.sessionId}:named:${sessionName}`;
  const childSessionId =
    namedId.length <= WORKFLOW_ID_MAX_CHARS ? namedId : `sub:${sha256(namedId)}`;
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
    parentToolCallId: toolCallId,
    childRequestId,
    childSessionId,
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
