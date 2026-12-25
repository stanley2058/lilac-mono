import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { Panic, Result, TaggedError, type Result as ResultType } from "better-result";

import { formatTaggedErrorForLog } from "@stanley2058/lilac-utils";

import {
  deleteIssueCommentReactionById,
  deleteIssueReactionById,
  getGithubWebBaseUrl,
  GithubApiError,
} from "./github-api";
import {
  githubReplyPrefix,
  parseGithubSessionId,
} from "@stanley2058/lilac-surface-contracts/github/github-ids";
import { markGithubAgentComment } from "./github-comment-marker";
import {
  clearGithubAck,
  clearGithubRequest,
  getGithubAck,
  getGithubLatestRequestForSession,
  getGithubRequestMeta,
  type GithubAckState,
} from "./github-state";
import type { SurfaceAdapter } from "@stanley2058/lilac-surface-contracts/adapter";
import { resolveBuiltinSurfaceRequestMessageRef } from "@stanley2058/lilac-surface-contracts/builtin-surface-protocols";
import { githubSurfaceProtocol } from "@stanley2058/lilac-surface-contracts/github/github-surface-protocol";
import type {
  SurfaceRelayDescriptor,
  SurfaceRelayPolicy,
  SurfaceRequestIngress,
  SurfaceRuntimeDescriptor,
  SurfaceWorkflowProgressPort,
  WorkflowProgressSendInput,
} from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import {
  createSurfaceWorkflowProgressPort,
  SurfaceIngressAcknowledgementCleanupFailed,
} from "@stanley2058/lilac-surface-contracts/runtime-descriptor";

// Bump when the declared workflow operation contract or failure policy changes.
export const GITHUB_WORKFLOW_PROGRESS_CONFIGURATION_REVISION = "github-workflow-progress-v1";

export type GithubWorkflowProgressApi = {
  readonly getGithubWebBaseUrl: typeof getGithubWebBaseUrl;
};

const DEFAULT_GITHUB_WORKFLOW_PROGRESS_API: GithubWorkflowProgressApi = { getGithubWebBaseUrl };

/** GitHub comments have no native reply target, so replies carry a permalink prefix instead. */
async function prepareGithubWorkflowSend(
  input: WorkflowProgressSendInput,
  api: GithubWorkflowProgressApi,
): Promise<WorkflowProgressSendInput> {
  if (!input.replyToMessageId) return input;
  const prefix = githubReplyPrefix({
    sessionId: input.channelId,
    messageId: input.replyToMessageId,
    webBaseUrl: await api.getGithubWebBaseUrl(),
  });
  return {
    channelId: input.channelId,
    content: { ...input.content, text: `${prefix}${input.content.text ?? ""}` },
    silent: input.silent,
  };
}

export function createGithubWorkflowProgressPort(
  adapter: SurfaceAdapter,
  api: GithubWorkflowProgressApi = DEFAULT_GITHUB_WORKFLOW_PROGRESS_API,
): SurfaceWorkflowProgressPort<"github"> {
  return createSurfaceWorkflowProgressPort<"github">({
    configurationRevision: GITHUB_WORKFLOW_PROGRESS_CONFIGURATION_REVISION,
    withAdapter: (_channelId, effect) => effect(adapter),
    sessionRef: (channelId) => ({ platform: "github", channelId }),
    messageRef: ({ channelId, messageId }) => ({ platform: "github", channelId, messageId }),
    prepareSend: (input) => prepareGithubWorkflowSend(input, api),
    prepareEditContent: (content) => ({
      ...content,
      text: markGithubAgentComment(content.text ?? ""),
    }),
  });
}

export type GithubAcknowledgementApi = {
  readonly deleteIssueReactionById: typeof deleteIssueReactionById;
  readonly deleteIssueCommentReactionById: typeof deleteIssueCommentReactionById;
};

const DEFAULT_GITHUB_ACKNOWLEDGEMENT_API: GithubAcknowledgementApi = {
  deleteIssueReactionById,
  deleteIssueCommentReactionById,
};

class GithubAcknowledgementDeleteFailed extends TaggedError("GithubAcknowledgementDeleteFailed")<{
  readonly cause: unknown;
  readonly isNotFound: boolean;
  readonly message: string;
}> {}

export function preserveGithubRelayPolicyPanic(cause: unknown): void {
  if (Panic.is(cause)) throw cause;
}

export async function deleteGithubAcknowledgement(
  input: {
    readonly requestId: string;
    readonly sessionId: string;
    readonly ack: GithubAckState;
  },
  api: GithubAcknowledgementApi,
): Promise<ResultType<void, GithubAcknowledgementDeleteFailed>> {
  const attempt = await Result.tryPromise({
    try: async () => {
      const meta = getGithubRequestMeta(input.requestId);
      const thread = (() => {
        if (meta?.repoFullName) {
          const [owner, repo] = meta.repoFullName.split("/");
          if (owner && repo) return { owner, repo };
        }
        return parseGithubSessionId(input.sessionId);
      })();
      if (input.ack.target.kind === "issue") {
        await api.deleteIssueReactionById({
          owner: thread.owner,
          repo: thread.repo,
          issueNumber: input.ack.target.issueNumber,
          reactionId: input.ack.reactionId,
        });
      } else {
        await api.deleteIssueCommentReactionById({
          owner: thread.owner,
          repo: thread.repo,
          commentId: input.ack.target.commentId,
          reactionId: input.ack.reactionId,
        });
      }
      return Result.ok(undefined);
    },
    catch: captureError,
  });

  if (attempt.isErr()) {
    const cause = attempt.error.cause;
    preserveGithubRelayPolicyPanic(cause);
    return Result.err(
      new GithubAcknowledgementDeleteFailed({
        cause,
        isNotFound: cause instanceof GithubApiError && cause.status === 404,
        message: "Failed to delete GitHub acknowledgement reaction",
      }),
    );
  }
  return attempt.value;
}

async function clearGithubIngressAcknowledgement(
  input: {
    readonly requestId: string;
    readonly sessionId: string;
  },
  api: GithubAcknowledgementApi,
): Promise<ResultType<void, SurfaceIngressAcknowledgementCleanupFailed>> {
  const ack = getGithubAck(input.requestId);
  if (!ack) {
    clearGithubRequest(input.requestId);
    return Result.ok(undefined);
  }

  const deleted = await deleteGithubAcknowledgement(
    {
      requestId: input.requestId,
      sessionId: input.sessionId,
      ack,
    },
    api,
  ).finally(() => {
    clearGithubAck(input.requestId);
    clearGithubRequest(input.requestId);
  });

  return deleted.match<ResultType<void, SurfaceIngressAcknowledgementCleanupFailed>>({
    ok: () => Result.ok(undefined),
    err: (error) =>
      error.isNotFound
        ? Result.ok(undefined)
        : Result.err(
            new SurfaceIngressAcknowledgementCleanupFailed({
              cause: formatTaggedErrorForLog(error),
              message: "Failed to clear surface ingress acknowledgement",
            }),
          ),
  });
}

export function createGithubRelayPolicy(
  input: {
    readonly acknowledgementApi?: GithubAcknowledgementApi;
  } = {},
): SurfaceRelayPolicy<"github"> {
  const acknowledgementApi = input.acknowledgementApi ?? DEFAULT_GITHUB_ACKNOWLEDGEMENT_API;
  return {
    refs: {
      createSessionRef: githubSurfaceProtocol.refs.createSessionRef,
      resolveInitialReplyTarget: ({ requestId, sessionId }) =>
        resolveBuiltinSurfaceRequestMessageRef({
          protocol: githubSurfaceProtocol,
          requestId,
          sessionRef: githubSurfaceProtocol.refs.createSessionRef(sessionId),
        }),
      decodeReanchorTarget: githubSurfaceProtocol.refs.decodeMessageRef,
    },
    finalization: {
      isFinalResponseSuperseded: ({ requestId, sessionId }) => {
        const latest = getGithubLatestRequestForSession(sessionId);
        return (
          getGithubRequestMeta(requestId)?.superseded === true ||
          (latest !== undefined && latest !== requestId)
        );
      },
      clearIngressAcknowledgement: (finalizationInput) =>
        clearGithubIngressAcknowledgement(finalizationInput, acknowledgementApi),
    },
  };
}

export function createGithubSurfaceRuntimeDescriptor(input: {
  readonly adapter: SurfaceAdapter;
  readonly requestIngress?: SurfaceRequestIngress;
  readonly createRelay?: (guardedAdapter: SurfaceAdapter) => SurfaceRelayDescriptor<"github">;
}): SurfaceRuntimeDescriptor<"github"> {
  return {
    protocol: githubSurfaceProtocol,
    adapter: input.adapter,
    ...(input.requestIngress ? { requestIngress: input.requestIngress } : {}),
    ...(input.createRelay ? { createRelay: input.createRelay } : {}),
    createWorkflowProgress: createGithubWorkflowProgressPort,
  };
}

type GithubSurfaceRuntimeCompositionLogger = {
  info(message: string, context: Readonly<Record<string, string>>): void;
  warn(message: string, context: Readonly<Record<string, string>>): void;
};

export function createConfiguredGithubSurfaceRuntimeDescriptor(input: {
  readonly adapter: SurfaceAdapter;
  readonly webhookSecret: string | undefined;
  readonly appCredentialsAvailable: boolean;
  readonly requestIngress: SurfaceRequestIngress;
  readonly createRelay: (guardedAdapter: SurfaceAdapter) => SurfaceRelayDescriptor<"github">;
  readonly logger: GithubSurfaceRuntimeCompositionLogger;
}): SurfaceRuntimeDescriptor<"github"> {
  const requestIngressAvailable = Boolean(input.webhookSecret) && input.appCredentialsAvailable;
  if (!requestIngressAvailable) {
    input.logger.warn("GitHub webhook ingress unavailable", {
      subsystem: "request-ingress",
      reason: input.webhookSecret ? "app-credentials-missing" : "webhook-secret-missing",
    });
  }
  if (!input.appCredentialsAvailable) {
    input.logger.info("GitHub output relay unavailable", {
      subsystem: "output-relay",
      reason: "app-credentials-missing",
    });
  }
  return createGithubSurfaceRuntimeDescriptor({
    adapter: input.adapter,
    ...(requestIngressAvailable ? { requestIngress: input.requestIngress } : {}),
    ...(input.appCredentialsAvailable ? { createRelay: input.createRelay } : {}),
  });
}
