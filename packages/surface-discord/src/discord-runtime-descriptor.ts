import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import type { CoreConfig } from "@stanley2058/lilac-utils";

import type { SurfaceAdapter } from "@stanley2058/lilac-surface-contracts/adapter";
import { resolveBuiltinSurfaceRequestMessageRef } from "@stanley2058/lilac-surface-contracts/builtin-surface-protocols";
import { discordSurfaceProtocol } from "@stanley2058/lilac-surface-contracts/discord/discord-surface-protocol";
import type {
  SurfaceAdapterIngress,
  SurfaceRelayDescriptor,
  SurfaceRelayPolicy,
  SurfaceRuntimeHealthPort,
  SurfaceRuntimeDescriptor,
  SurfaceWorkflowProgressPort,
} from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import { createSurfaceWorkflowProgressPort } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import {
  createDiscordQuestionPort,
  type DiscordQuestionAnswerSource,
} from "./discord-question-port";
import {
  createDiscordThreadControl,
  type ProjectDiscordDisplayMessages,
} from "./discord-thread-control";
import type {
  DiscordRelayPort,
  DiscordRouterView,
} from "@stanley2058/lilac-discord-store/discord-relay";
import type { TranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";

// Bump when the declared workflow operation contract or failure policy changes.
const DISCORD_WORKFLOW_PROGRESS_CONFIGURATION_REVISION = "discord-workflow-progress-v1";

export function createDiscordWorkflowProgressPort(
  adapter: SurfaceAdapter,
): SurfaceWorkflowProgressPort<"discord"> {
  return createSurfaceWorkflowProgressPort<"discord">({
    configurationRevision: DISCORD_WORKFLOW_PROGRESS_CONFIGURATION_REVISION,
    withAdapter: (_channelId, effect) => effect(adapter),
    sessionRef: (channelId) => ({ platform: "discord", channelId }),
    messageRef: ({ channelId, messageId }) => ({ platform: "discord", channelId, messageId }),
  });
}

async function adaptDiscordSkippedOutputCleanupResultToHost(
  adapter: SurfaceAdapter,
  ref: Parameters<SurfaceAdapter["deleteMsg"]>[0],
  mayStillWrite?: () => boolean,
): Promise<void> {
  adaptToolResultToHost(await adapter.deleteMsg(ref, mayStillWrite));
}

export function createDiscordRelayPolicy(adapter: SurfaceAdapter): SurfaceRelayPolicy<"discord"> {
  return {
    refs: {
      createSessionRef: discordSurfaceProtocol.refs.createSessionRef,
      resolveInitialReplyTarget: ({ requestId, sessionId }) =>
        resolveBuiltinSurfaceRequestMessageRef({
          protocol: discordSurfaceProtocol,
          requestId,
          sessionRef: discordSurfaceProtocol.refs.createSessionRef(sessionId),
        }),
      decodeReanchorTarget: discordSurfaceProtocol.refs.decodeMessageRef,
    },
    finalization: {
      cleanupSkippedOutput: async ({ ref, mayStillWrite }) =>
        adaptDiscordSkippedOutputCleanupResultToHost(adapter, ref, mayStillWrite),
    },
  };
}

export function createDiscordSurfaceRuntimeDescriptor(input: {
  readonly adapter: SurfaceAdapter;
  readonly questionAnswers?: DiscordQuestionAnswerSource;
  readonly adapterIngress: SurfaceAdapterIngress<"discord">;
  readonly health?: SurfaceRuntimeHealthPort;
  readonly createRelay: (guardedAdapter: SurfaceAdapter) => SurfaceRelayDescriptor<"discord">;
  readonly getConfig: () => Promise<CoreConfig>;
  readonly projectDisplayMessages: ProjectDiscordDisplayMessages;
  /** Posts messages for native runs; without it, agents can only read Discord threads. */
  readonly messageRelay?: DiscordRelayPort;
  readonly router?: DiscordRouterView;
  readonly transcriptStore?: () => TranscriptStore | undefined;
}): SurfaceRuntimeDescriptor<"discord"> {
  const questionAnswers = input.questionAnswers;
  return {
    protocol: discordSurfaceProtocol,
    adapter: input.adapter,
    adapterIngress: input.adapterIngress,
    ...(input.health ? { health: input.health } : {}),
    createRelay: input.createRelay,
    createWorkflowProgress: createDiscordWorkflowProgressPort,
    createThreadControl: (guardedAdapter: SurfaceAdapter) =>
      createDiscordThreadControl({
        adapter: guardedAdapter,
        getConfig: input.getConfig,
        projectDisplayMessages: input.projectDisplayMessages,
        ...(input.messageRelay ? { relay: input.messageRelay } : {}),
        ...(input.router ? { router: input.router } : {}),
        ...(input.transcriptStore ? { transcriptStore: input.transcriptStore } : {}),
      }),
    ...(questionAnswers
      ? {
          createQuestion: (guardedAdapter: SurfaceAdapter) =>
            createDiscordQuestionPort({ adapter: guardedAdapter, answers: questionAnswers }),
        }
      : {}),
  };
}
