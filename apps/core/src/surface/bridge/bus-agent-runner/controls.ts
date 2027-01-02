import { type ModelMessage, type ToolSet, type UserContent } from "ai";
import { Result } from "better-result";
import { type StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { AiSdkPiAgent, commitMessage, type AgentInputQueueId } from "@stanley2058/lilac-agent";
import {
  discordInputKeys,
  withoutDiscordInput,
} from "@stanley2058/lilac-surface-discord/discord-input";
import { isJobWakeRequestRaw, parseRequestControlFromRaw } from "./raw";
import { holdsAllInput, type Enqueued, type SessionQueue } from "./session-queue";

/** Checked again after each await before the agent is used. */
export type RunningAgentControlTarget = {
  readonly isCurrent: () => boolean;
  readonly acceptsInput: () => boolean;
  readonly canApply?: () => boolean;
  readonly dropEnded: () => Promise<void>;
};

type RetainControl = (
  checkpoint:
    | { readonly kind: "canonical" }
    | { readonly kind: "prompted" }
    | { readonly kind: "queued"; readonly inputId: AgentInputQueueId }
    | { readonly kind: "pending" },
) => void;

/**
 * Waits for the agent or its children to settle run through `settle`, which orders them per
 * session, so the caller never blocks on them. `target-ended` means the agent was not touched; the
 * caller then routes the control as if it had arrived after the run. Input is applied in the order in
 * which it came, and is `cancelled` if the run is cancelled while the input still loads.
 */
export async function applyToRunningAgent(
  agent: AiSdkPiAgent<ToolSet>,
  entry: Enqueued,
  cancelledByRequestId: Set<string>,
  activeRun: SessionQueue["activeRun"],
  retainControl: RetainControl,
  settle: (operation: () => Promise<void>) => void,
  target: RunningAgentControlTarget,
): Promise<"applied" | "target-ended" | "cancelled"> {
  const apply = (cancelled?: Promise<"cancelled">) =>
    applyInTurn(
      agent,
      entry,
      cancelledByRequestId,
      activeRun,
      retainControl,
      settle,
      target,
      cancelled,
    );
  const isCancel = parseRequestControlFromRaw(entry.raw).cancel;
  if (!activeRun || isCancel || !target.acceptsInput()) return apply();
  const previous = activeRun.loadingInput ?? Promise.resolve();
  const turn = Promise.withResolvers<void>();
  activeRun.loadingInput = turn.promise;
  return previous
    .then(() => apply(activeRun.cancelled.promise))
    .finally(() => {
      turn.resolve();
      if (activeRun.loadingInput === turn.promise) activeRun.loadingInput = undefined;
    });
}

export function cancelRunningAgent(
  agent: AiSdkPiAgent<ToolSet>,
  requestId: string,
  cancelledByRequestId: Set<string>,
  activeRun: SessionQueue["activeRun"],
  settle: (operation: () => Promise<void>) => void,
): void {
  if (activeRun) activeRun.acceptsInput = false;
  activeRun?.cancelled.resolve("cancelled");
  cancelledByRequestId.add(requestId);
  // Neither an earlier control nor a failure to end the children may keep the agent at work.
  // A running command can still become an await job, so the stop and the abort must not be apart.
  const jobsStopped = activeRun?.stopAwaitJobs?.();
  agent.cancel();
  activeRun?.notifyWaiters();
  settle(async () => {
    await Promise.all([activeRun?.liveParent?.cancelAll("parent request aborted"), jobsStopped]);
  });
}

async function applyInTurn(
  agent: AiSdkPiAgent<ToolSet>,
  entry: Enqueued,
  cancelledByRequestId: Set<string>,
  activeRun: SessionQueue["activeRun"],
  retainControl: RetainControl,
  settle: (operation: () => Promise<void>) => void,
  target: RunningAgentControlTarget,
  cancelled: Promise<"cancelled"> | undefined,
): Promise<"applied" | "target-ended" | "cancelled"> {
  activeRun?.flushOutput();
  const liveParent = activeRun?.liveParent;
  const notifyWaiters = activeRun?.notifyWaiters;
  const cancel = parseRequestControlFromRaw(entry.raw).cancel;
  const heldInput = activeRun?.heldDiscordInput ?? new Set<string>();
  const storedMessages = cancel
    ? entry.storedMessages
    : withoutDiscordInput(entry.storedMessages, heldInput);
  const loading =
    !cancel && activeRun?.materializeStoredMessages
      ? activeRun.materializeStoredMessages(storedMessages)
      : entry.messages;
  const providerMessages = await Promise.race([...(cancelled ? [cancelled] : []), loading]);
  if (providerMessages === "cancelled") return "cancelled";
  // An idle agent whose run already finalized would start a model run nobody owns.
  if (!target.isCurrent()) return "target-ended";
  if (target.canApply && !target.canApply()) return "target-ended";
  if (holdsAllInput(entry.storedMessages, storedMessages)) {
    retainControl({ kind: "canonical" });
    return "applied";
  }
  // A finalizing run can still be cancelled, but input would start a model call it never reads.
  if (!cancel && !target.acceptsInput()) return "target-ended";
  // The agent joins adjacent strings. Keep wake text out of the preceding Discord message's history key.
  const separateWake = entry.requestClient === "discord" && isJobWakeRequestRaw(entry.raw);
  const merged = commitMessage(mergeToSingleUserMessage(providerMessages, separateWake));
  if (!cancel) {
    activeRun?.rememberStoredMessages([merged], [mergeToSingleStoredUserMessage(storedMessages)]);
  }
  const retainAppliedControl: typeof retainControl = (checkpoint) => {
    retainControl(checkpoint);
    if (cancel) return;
    for (const key of discordInputKeys(storedMessages)) heldInput.add(key);
  };
  const queueWhileIdle = (mode: "followUp" | "steer") => {
    const inputId =
      mode === "steer"
        ? agent.steer(merged, target.canApply)
        : agent.followUp(merged, target.canApply);
    retainAppliedControl({ kind: "queued", inputId });
    notifyWaiters?.();
  };

  const cancelRun = () => {
    retainAppliedControl({ kind: "pending" });
    cancelRunningAgent(agent, entry.requestId, cancelledByRequestId, activeRun, settle);
  };

  const interruptForSteer = async () => {
    await agent.interruptQueuedSteeringAsync();
    notifyWaiters?.();
  };

  const promptWhileIdle = () => {
    retainAppliedControl({ kind: "prompted" });
    activeRun?.nativeOutput?.input(userInputText(entry.messages));
    void observePrompt();
    notifyWaiters?.();

    async function observePrompt(): Promise<void> {
      const prompted = await Result.tryPromise({
        try: () => agent.prompt(merged),
        catch: () => undefined,
      });
      if (prompted.match({ ok: () => false, err: () => true })) notifyWaiters?.();
    }
  };

  if (!cancel) {
    activeRun?.setCurrentTurnContext(entry.currentTurnUserId, entry.currentTurnMessageRef);
  }

  /** Whether the run itself starts the agent next, which it cannot do once a message has. */
  const isStartedByRun =
    activeRun?.started === false ||
    (liveParent?.snapshot().hasPendingCompletions ?? false) ||
    (activeRun?.hasPendingJobEvents?.() ?? false);

  if (!agent.state.isStreaming) {
    switch (entry.queue) {
      case "steer": {
        if (isStartedByRun) {
          queueWhileIdle("steer");
          return "applied";
        }
        promptWhileIdle();
        return "applied";
      }
      case "followUp":
      case "prompt": {
        if (isStartedByRun) {
          queueWhileIdle("followUp");
          return "applied";
        }
        promptWhileIdle();
        return "applied";
      }
      case "interrupt": {
        if (cancel) {
          cancelRun();
          return "applied";
        }
        if (isStartedByRun) {
          queueWhileIdle("steer");
          return "applied";
        }
        settle(async () => {
          // Earlier controls in this session may have held the queue until the run ended.
          if (!target.isCurrent() || !target.acceptsInput()) return target.dropEnded();
          // An earlier control in the queue may have started it.
          if (agent.state.isStreaming) {
            retainAppliedControl({ kind: "queued", inputId: agent.steer(merged, target.canApply) });
            return interruptForSteer();
          }
          // Not awaited, because the later controls must not wait until its whole turn ends.
          promptWhileIdle();
        });
        return "applied";
      }
      default: {
        const _exhaustive: never = entry.queue;
        return _exhaustive;
      }
    }
  }

  switch (entry.queue) {
    case "steer": {
      const steeringId = agent.steer(merged, target.canApply);
      retainAppliedControl({ kind: "queued", inputId: steeringId });
      notifyWaiters?.();
      return "applied";
    }
    case "followUp": {
      const followUpId = agent.followUp(merged, target.canApply);
      retainAppliedControl({ kind: "queued", inputId: followUpId });
      notifyWaiters?.();
      return "applied";
    }
    case "interrupt": {
      if (cancel) {
        cancelRun();
        return "applied";
      }
      const steeringId = agent.steer(merged, target.canApply);
      retainAppliedControl({ kind: "queued", inputId: steeringId });
      settle(interruptForSteer);
      return "applied";
    }
    case "prompt": {
      // Cannot prompt while streaming.
      const followUpId = agent.followUp(merged, target.canApply);
      retainAppliedControl({ kind: "queued", inputId: followUpId });
      notifyWaiters?.();
      return "applied";
    }
    default: {
      const _exhaustive: never = entry.queue;
      return _exhaustive;
    }
  }
}

export function userInputText(messages: readonly ModelMessage[]): string {
  return messages
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join(""),
    )
    .join("\n\n");
}

export function mergeToSingleUserMessage(
  messages: ModelMessage[],
  separateWake = false,
): ModelMessage {
  const userMessages = messages.filter((m) => m.role === "user");
  if (userMessages.length === 0) {
    return { role: "user", content: "" };
  }

  const hasMultipart = userMessages.some((m) => typeof m.content !== "string");

  if (separateWake || hasMultipart) {
    const parts: UserContent = [];
    for (let i = 0; i < userMessages.length; i++) {
      const msg = userMessages[i]!;
      if (i > 0) {
        parts.push({ type: "text", text: "\n\n" });
      }

      if (typeof msg.content === "string") {
        if (msg.content.length > 0) {
          parts.push({ type: "text", text: msg.content });
        }
      } else {
        parts.push(...msg.content);
      }
    }

    return {
      role: "user",
      content: parts,
    };
  }

  const parts: string[] = [];
  for (const m of userMessages) {
    if (typeof m.content === "string") {
      parts.push(m.content);
    }
  }

  return {
    role: "user",
    content: parts.join("\n\n").trim(),
  };
}

function mergeToSingleStoredUserMessage(messages: readonly StoredMessageV1[]): StoredMessageV1 {
  const userMessages = messages.filter(
    (message): message is Extract<StoredMessageV1, { readonly role: "user" }> =>
      message.role === "user",
  );
  if (userMessages.length === 0) return { role: "user", content: "" };
  const hasMultipart = userMessages.some((message) => typeof message.content !== "string");
  if (!hasMultipart) {
    return {
      role: "user",
      content: userMessages
        .flatMap((message) => (typeof message.content === "string" ? [message.content] : []))
        .join("\n\n")
        .trim(),
    };
  }

  const content: Exclude<Extract<StoredMessageV1, { readonly role: "user" }>["content"], string> =
    [];
  for (let index = 0; index < userMessages.length; index += 1) {
    const message = userMessages[index];
    if (!message) continue;
    if (index > 0) content.push({ type: "text", text: "\n\n" });
    if (typeof message.content === "string") {
      if (message.content.length > 0) content.push({ type: "text", text: message.content });
      continue;
    }
    content.push(...message.content);
  }
  return { role: "user", content };
}

export function hasFiles(messages: readonly StoredMessageV1[]): boolean {
  return messages.some(
    ({ role, content }) =>
      role === "user" &&
      typeof content !== "string" &&
      content.some((part) => part.type !== "text"),
  );
}
