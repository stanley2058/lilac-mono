import path from "node:path";
import type { WorkflowRun } from "@stanley2058/lilac-workflow/workflow-domain";
import type { Production } from "../production";
import type { SimulatedChat } from "./chat";
import type { ExtendCore } from "./core-extension";

type CardProduction = {
  readonly actions: typeof import("@stanley2058/lilac-workflow/workflow-action-resolver");
  readonly progress: typeof import("@stanley2058/lilac-workflow/workflow-progress-projector");
};

export async function loadCards({ root }: Production): Promise<CardProduction> {
  const directory = path.join(root, "packages/workflow/src");
  return {
    actions: await import(path.join(directory, "workflow-action-resolver.ts")),
    progress: await import(path.join(directory, "workflow-progress-projector.ts")),
  };
}

/** The cards of workflow runs in the chat, and what their buttons do, as production makes them. */
export function extendWithCards({ actions, progress }: CardProduction): ExtendCore {
  return ({ bus, workflows: store, fatal: reportFatalError }) => ({
    parts: {
      startWorkflowActions: (surfaces, ports) =>
        actions.startWorkflowActionResolver({
          bus,
          store,
          ports,
          subscriptionId: "workflow-actions",
          surfaceProtocolResolver: surfaces.protocolResolver(),
          reportFatalError,
        }),
      createWorkflowProgress: (ports) =>
        new progress.WorkflowProgressProjector({
          bus,
          store,
          ports,
          subscriptionId: "workflow-progress",
          reportFatalError,
        }),
    },
  });
}

/** The run as a user starts it from a channel, where its card then stands. */
export function runWithCard(run: WorkflowRun, chat: SimulatedChat, channel: string): WorkflowRun {
  const channelId = chat.server.idOf(channel);
  return {
    ...run,
    origin: { ...run.origin, sessionId: channelId, userId: chat.server.idOf("user") },
    progressTarget: { platform: "discord", channelId, replyToMessageId: null },
  };
}
