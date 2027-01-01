import { MAX_WORKFLOW_RESULT_LENGTH, type WorkflowCard } from "@stanley2058/lilac-client-protocol";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import type { SurfaceAction, SurfacePlatform } from "@stanley2058/lilac-surface-contracts/types";
import type {
  DurableWorkflowStore,
  WorkflowOperationProgressSummary,
} from "./durable-workflow-store";
import type {
  JsonValue,
  WorkflowOperation,
  WorkflowOperationState,
  WorkflowRevision,
  WorkflowRun,
  WorkflowSurfaceActionKind,
} from "./workflow-domain";

export type WorkflowProgressCounts = {
  completed: number;
  queued: number;
  active: number;
  waiting: number;
  failed: number;
  cancelled: number;
  total: number;
};

export type WorkflowProgressPhase = WorkflowProgressCounts & {
  name: string;
};

export type WorkflowProgressWait = {
  kind: "reply" | "sleep";
  prompt: string;
  dueAt: number | null;
  deadlineAt: number | null;
  requiresReplyToMessage: boolean;
  isCurrentChannel: boolean;
};

export type WorkflowProgressView = {
  run: WorkflowRun;
  revision: WorkflowRevision;
  elapsedMs: number;
  progress: WorkflowProgressCounts;
  phases: WorkflowProgressPhase[];
  recentOperations: Array<Pick<WorkflowOperation, "label" | "phase" | "kind" | "state">>;
  waits: WorkflowProgressWait[];
  agents: { used: number; active: number; queued: number };
  nextTriggerAt: number | null;
  availableActions: WorkflowSurfaceActionKind[];
  manualReconciliationRequired: boolean;
  sensitive: boolean;
};

export class WorkflowProgressViewFailed extends TaggedError("WorkflowProgressViewFailed")<{
  readonly message: string;
}> {}

function workflowProgressViewFailure(message: string): WorkflowProgressViewFailed {
  return new WorkflowProgressViewFailed({ message });
}

function schemaContainsSensitive(value: JsonValue): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(schemaContainsSensitive);
  return (
    value["sensitive"] === true ||
    Object.values(value).some((child) => schemaContainsSensitive(child))
  );
}

export function redactWorkflowValue(value: JsonValue, schema: JsonValue | undefined): JsonValue {
  if (
    schema !== undefined &&
    schema !== null &&
    typeof schema === "object" &&
    !Array.isArray(schema) &&
    schema["sensitive"] === true
  ) {
    return "<redacted>";
  }
  if (Array.isArray(value)) {
    const itemSchema =
      schema !== undefined &&
      schema !== null &&
      typeof schema === "object" &&
      !Array.isArray(schema)
        ? schema["items"]
        : undefined;
    return value.map((item) => redactWorkflowValue(item, itemSchema));
  }
  if (value === null || typeof value !== "object") return value;
  const properties =
    schema !== undefined &&
    schema !== null &&
    typeof schema === "object" &&
    !Array.isArray(schema) &&
    schema["properties"] !== null &&
    typeof schema["properties"] === "object" &&
    !Array.isArray(schema["properties"])
      ? schema["properties"]
      : undefined;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      redactWorkflowValue(child, properties?.[key]),
    ]),
  );
}

function availableActions(input: {
  run: WorkflowRun;
  manualReconciliationRequired: boolean;
}): WorkflowSurfaceActionKind[] {
  if (
    input.manualReconciliationRequired &&
    ["queued", "running", "blocked", "paused"].includes(input.run.state)
  ) {
    return ["cancel"];
  }
  if (["queued", "running", "blocked"].includes(input.run.state)) return ["pause", "cancel"];
  if (input.run.state === "paused") return ["resume", "cancel"];
  return [];
}

function emptyCounts(): WorkflowProgressCounts {
  return {
    completed: 0,
    queued: 0,
    active: 0,
    waiting: 0,
    failed: 0,
    cancelled: 0,
    total: 0,
  };
}

function addOperationSummary(
  counts: WorkflowProgressCounts,
  summary: WorkflowOperationProgressSummary,
): void {
  counts.total += summary.count;
  if (summary.state === "succeeded") counts.completed += summary.count;
  else if (summary.state === "queued") counts.queued += summary.count;
  else if (summary.kind === "wait" && summary.state === "blocked") {
    counts.waiting += summary.count;
  } else if (["dispatched", "running", "blocked"].includes(summary.state)) {
    counts.active += summary.count;
  } else if (["failed", "timed_out"].includes(summary.state)) counts.failed += summary.count;
  else if (summary.state === "cancelled") counts.cancelled += summary.count;
}

function agentUsageCount(summary: WorkflowOperationProgressSummary): number {
  switch (summary.state) {
    case "queued":
      return 0;
    case "cancelled":
      return summary.startedCount;
    case "dispatched":
    case "running":
    case "blocked":
    case "succeeded":
    case "failed":
    case "timed_out":
      return summary.count;
  }
}

function summarizePhases(
  summaries: readonly WorkflowOperationProgressSummary[],
  sensitive: boolean,
): WorkflowProgressPhase[] {
  const phases = new Map<string, WorkflowProgressPhase>();
  for (const summary of summaries) {
    const name = sensitive ? "Workflow" : (summary.phase ?? "Workflow");
    const phase = phases.get(name) ?? { name, ...emptyCounts() };
    addOperationSummary(phase, summary);
    phases.set(name, phase);
  }
  return [...phases.values()];
}

export async function buildWorkflowProgressViewResult(input: {
  store: DurableWorkflowStore;
  runId: string;
  now?: number;
}): Promise<ResultType<WorkflowProgressView, WorkflowProgressViewFailed>> {
  return Result.gen(function* () {
    const run = yield* input.store
      .getRun(input.runId)
      .mapError((error) => workflowProgressViewFailure(error.message));
    if (!run)
      return Result.err(workflowProgressViewFailure(`Workflow run not found: ${input.runId}`));
    const revision = yield* input.store
      .getRevision(run.revisionId)
      .mapError((error) => workflowProgressViewFailure(error.message));
    if (!revision) {
      return Result.err(
        workflowProgressViewFailure(`Workflow revision not found: ${run.revisionId}`),
      );
    }
    const operationSummaries = yield* input.store
      .summarizeMeaningfulOperations(run.runId)
      .mapError((error) => workflowProgressViewFailure(error.message));
    const recentOperations = yield* input.store
      .listRecentMeaningfulOperations(run.runId, 5)
      .mapError((error) => workflowProgressViewFailure(error.message));
    const trigger = yield* input.store
      .getTriggerByLastRunId(run.runId)
      .mapError((error) => workflowProgressViewFailure(error.message));
    const sensitive = schemaContainsSensitive(run.inputSchemaSnapshot);
    const progress = emptyCounts();
    for (const summary of operationSummaries) addOperationSummary(progress, summary);
    const waits = [];
    for (const options of [
      { runId: run.runId, state: "pending", matchKind: "reply", limit: 5 },
      { runId: run.runId, state: "claimed", matchKind: "reply", limit: 5 },
      { runId: run.runId, state: "pending", matchKind: "sleep", limit: 5 },
      { runId: run.runId, state: "claimed", matchKind: "sleep", limit: 5 },
    ] satisfies Parameters<DurableWorkflowStore["listWaits"]>[0][]) {
      const listed = yield* input.store
        .listWaits(options)
        .mapError((error) => workflowProgressViewFailure(error.message));
      waits.push(...listed);
    }
    const renderedWaits: WorkflowProgressWait[] = [];
    for (const wait of waits.sort((left, right) => left.createdAt - right.createdAt)) {
      const operation = yield* input.store
        .getOperation(run.runId, wait.operationId)
        .mapError((error) => workflowProgressViewFailure(error.message));
      let prompt: string;
      switch (wait.match.kind) {
        case "reply":
          prompt = sensitive ? "Waiting for your reply" : (operation?.label ?? "Waiting for reply");
          break;
        case "sleep":
          prompt = sensitive ? "Waiting" : (operation?.label ?? "Waiting");
          break;
      }
      renderedWaits.push({
        kind: wait.match.kind,
        prompt,
        dueAt: wait.dueAt,
        deadlineAt: wait.deadlineAt,
        requiresReplyToMessage: wait.match.kind === "reply" && wait.match.messageId !== null,
        isCurrentChannel:
          wait.match.kind === "reply" &&
          run.progressTarget?.platform === wait.match.platform &&
          run.progressTarget.channelId === wait.match.channelId,
      });
    }
    const visibleOperations = recentOperations.map(({ label, phase, kind, state }) => ({
      label: sensitive ? null : label,
      phase: sensitive ? null : phase,
      kind,
      state,
    }));
    const agentSummaries = operationSummaries.filter((summary) => summary.kind === "agent");
    const end = run.terminalAt ?? input.now ?? Date.now();
    const reconciliation = yield* input.store
      .getManualReconciliationDetail(run.runId)
      .mapError((error) => workflowProgressViewFailure(error.message));
    const manualReconciliationRequired = reconciliation !== null;
    return Result.ok({
      run,
      revision,
      elapsedMs: Math.max(0, end - (run.startedAt ?? run.createdAt)),
      progress,
      phases: summarizePhases(operationSummaries, sensitive),
      recentOperations: visibleOperations,
      waits: renderedWaits,
      agents: {
        used: agentSummaries.reduce((total, summary) => total + agentUsageCount(summary), 0),
        active: agentSummaries
          .filter((summary) => ["dispatched", "running"].includes(summary.state))
          .reduce((total, summary) => total + summary.count, 0),
        queued: agentSummaries
          .filter((summary) => summary.state === "queued")
          .reduce((total, summary) => total + summary.count, 0),
      },
      nextTriggerAt: trigger?.nextFireAt ?? null,
      availableActions: availableActions({ run, manualReconciliationRequired }),
      manualReconciliationRequired,
      sensitive,
    });
  });
}

function actionLabel(kind: WorkflowSurfaceActionKind): string {
  return kind[0]!.toUpperCase() + kind.slice(1);
}

export function toSurfaceActions(input: {
  view: WorkflowProgressView;
  actionIds: ReadonlyMap<WorkflowSurfaceActionKind, string>;
}): SurfaceAction[] {
  return input.view.availableActions.flatMap((kind) => {
    const actionId = input.actionIds.get(kind);
    if (!actionId) return [];
    return [
      {
        actionId,
        label: actionLabel(kind),
        style: kind === "cancel" ? "danger" : "secondary",
      },
    ];
  });
}

function bounded(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 3)).trimEnd()}...`;
}

function escapeInlineMarkdown(text: string): string {
  return text
    .replaceAll("\\", "\\\\")
    .replaceAll(/([`*_[\]{}()#+\-.!|<>~])/gu, "\\$1")
    .replaceAll("@", "@\u200b");
}

function oneLine(text: string, max: number): string {
  return bounded(escapeInlineMarkdown(text.replaceAll(/\s+/gu, " ").trim()), max);
}

function formatDuration(elapsedMs: number): string {
  const seconds = Math.floor(elapsedMs / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60)
    return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

function formatTimestamp(platform: SurfacePlatform, value: number): string {
  const date = new Date(value);
  if (!Number.isFinite(value) || Number.isNaN(date.getTime())) return "at a distant future time";
  if (platform === "discord") return `<t:${Math.floor(value / 1_000)}:R>`;
  return date.toISOString();
}

function presentationStatus(view: WorkflowProgressView): WorkflowCard["status"] {
  if (view.manualReconciliationRequired) return "needs-attention";
  if (["running", "blocked"].includes(view.run.state)) {
    if (view.waits.some((wait) => wait.kind === "reply")) return "waiting-reply";
    if (view.waits.some((wait) => wait.kind === "sleep")) return "waiting";
  }
  return view.run.state;
}

function presentationState(view: WorkflowProgressView): string {
  const labels = {
    queued: "Queued",
    running: "Running",
    blocked: "Blocked",
    waiting: "Waiting",
    "waiting-reply": "Waiting for your reply",
    paused: "Paused",
    "needs-attention": "Needs attention",
    succeeded: "Succeeded",
    failed: "Failed",
    cancelled: "Cancelled",
  } satisfies Record<WorkflowCard["status"], string>;
  return labels[presentationStatus(view)];
}

function progressSummary(counts: WorkflowProgressCounts): string | null {
  if (counts.total === 0) return null;
  const noun = counts.total === 1 ? "step" : "steps";
  const details = [
    `${counts.completed}/${counts.total} ${noun} complete`,
    counts.queued > 0 ? `${counts.queued} queued` : null,
    counts.active > 0 ? `${counts.active} active` : null,
    counts.waiting > 0 ? `${counts.waiting} waiting` : null,
    counts.failed > 0 ? `${counts.failed} failed` : null,
    counts.cancelled > 0 ? `${counts.cancelled} stopped` : null,
  ].filter((part): part is string => part !== null);
  return details.join(" · ");
}

function phaseLine(phase: WorkflowProgressPhase): string {
  const details = [
    `${phase.completed}/${phase.total} complete`,
    phase.queued > 0 ? `${phase.queued} queued` : null,
    phase.active > 0 ? `${phase.active} active` : null,
    phase.waiting > 0 ? `${phase.waiting} waiting` : null,
    phase.failed > 0 ? `${phase.failed} failed` : null,
    phase.cancelled > 0 ? `${phase.cancelled} stopped` : null,
  ].filter((part): part is string => part !== null);
  return `- ${oneLine(phase.name, 80)}: ${details.join(" · ")}`;
}

function operationState(state: WorkflowOperationState, kind: WorkflowOperation["kind"]): string {
  if (state === "succeeded") return "complete";
  if (state === "timed_out") return "timed out";
  if (state === "cancelled") return "stopped";
  if (state === "blocked" && kind === "wait") return "waiting";
  if (state === "dispatched") return "starting";
  return state;
}

function renderTextBlock(
  text: string,
  max: number,
  language = "text",
): {
  text: string;
  truncated: boolean;
} {
  const normalized = text.trim() || "Completed without output.";
  const escaped = normalized.replaceAll("```", "` ` `");
  return {
    text: `\`\`\`${language}\n${bounded(escaped, max)}\n\`\`\``,
    truncated: escaped.length > max,
  };
}

function renderResult(result: JsonValue): { text: string; truncated: boolean } {
  if (typeof result === "string") return renderTextBlock(result, 1_200);
  return renderTextBlock(JSON.stringify(result, null, 2), 1_200, "json");
}

/** Begins the card of a run, whatever its state. */
const NEXT_RUN = "Next run: ";

export function workflowProgressHeading({ revision }: WorkflowProgressView): string {
  return `## ${revision.name}\n${oneLine(revision.metadata.description, 240)}`;
}

/** Whether both show the same end of a run. The time of the next run changes later. */
export function showsSameEnd(left: string, right: string): boolean {
  const end = (text: string) =>
    text
      .split("\n")
      .filter((line) => !line.startsWith(NEXT_RUN))
      .join("\n")
      .trimEnd();
  return end(left) === end(right);
}

export function renderWorkflowProgressView(input: {
  view: WorkflowProgressView;
  platform: SurfacePlatform;
  actions: SurfaceAction[];
}): { text: string; actions: SurfaceAction[]; attachments: [] } {
  const view = input.view;
  const terminal = ["succeeded", "failed", "cancelled"].includes(view.run.state);
  const lines = [
    workflowProgressHeading(view),
    "",
    `**${presentationState(view)}** · ${formatDuration(view.elapsedMs)}`,
  ];

  if (view.manualReconciliationRequired) {
    lines.push(
      "",
      "The workflow could not confirm an operation's outcome. Cancel it and start a new run.",
    );
  } else {
    const waitsAreActionable = ["running", "blocked"].includes(view.run.state);
    const replyWait = waitsAreActionable
      ? view.waits.find((wait) => wait.kind === "reply")
      : undefined;
    const sleepWait = waitsAreActionable
      ? view.waits.find((wait) => wait.kind === "sleep")
      : undefined;
    if (replyWait) {
      lines.push("", `**Action required:** ${oneLine(replyWait.prompt, 300)}`);
      if (replyWait.isCurrentChannel) {
        lines.push(
          replyWait.requiresReplyToMessage
            ? "Reply to the original prompt message to continue."
            : "Reply in this channel to continue.",
        );
      } else {
        lines.push(
          replyWait.requiresReplyToMessage
            ? "Reply to the original prompt message in the originating Discord channel to continue."
            : "Reply in the originating Discord channel to continue.",
        );
      }
      if (replyWait.deadlineAt !== null) {
        lines.push(`Response deadline: ${formatTimestamp(input.platform, replyWait.deadlineAt)}`);
      }
    } else if (sleepWait?.dueAt !== null && sleepWait?.dueAt !== undefined) {
      lines.push("", `Resumes ${formatTimestamp(input.platform, sleepWait.dueAt)}.`);
    }
  }

  if (terminal && !view.sensitive) {
    if (view.run.state === "succeeded" && view.run.result !== null) {
      const result = renderResult(view.run.result);
      lines.push("", "**Result**", result.text);
      if (result.truncated) {
        lines.push("Result shortened for this card. Ask Lilac for the full workflow result.");
      }
    } else if (view.run.state === "succeeded" && view.run.resultArtifact) {
      lines.push(
        "",
        "**Result**",
        "The result is too large to display here. Ask Lilac for the full workflow result.",
      );
    } else if (view.run.terminalDetail) {
      lines.push("", "**Reason**", renderTextBlock(view.run.terminalDetail, 600).text);
    }
  }

  const summary = progressSummary(view.progress);
  if (summary) lines.push("", summary);

  if (view.phases.length > 1) {
    const visiblePhases = view.phases.slice(0, 4);
    lines.push("", "**Progress**", ...visiblePhases.map(phaseLine));
    if (view.phases.length > visiblePhases.length) {
      lines.push(`- ${view.phases.length - visiblePhases.length} more phases`);
    }
  }

  if (!terminal) {
    const operations = visibleOperations(view).slice(0, 3);
    if (operations.length > 0) {
      const hasActive = operations.some((operation) =>
        ["queued", "dispatched", "running", "blocked"].includes(operation.state),
      );
      lines.push(
        "",
        hasActive ? "**Now**" : "**Recent**",
        ...operations.map(
          (operation) =>
            `- ${oneLine(operation.label ?? (operation.kind === "agent" ? "Agent step" : "Wait"), 140)} — ${operationState(operation.state, operation.kind)}`,
        ),
      );
    }
  }

  if (view.agents.used > 0 || view.agents.queued > 0) {
    const agentParts = [
      view.agents.active > 0 ? `${view.agents.active} active` : null,
      view.agents.queued > 0 ? `${view.agents.queued} queued` : null,
      view.agents.used > 0 ? `${view.agents.used} used` : null,
    ].filter((part): part is string => part !== null);
    lines.push("", `Agents: ${agentParts.join(" · ")}`);
  }
  if (view.nextTriggerAt !== null) {
    lines.push(`${NEXT_RUN}${formatTimestamp(input.platform, view.nextTriggerAt)}`);
  }

  return {
    text: bounded(lines.join("\n"), 4_000),
    actions: input.actions,
    attachments: [],
  };
}

function visibleOperations(view: WorkflowProgressView) {
  const waitVisible = view.waits.length > 0;
  return view.recentOperations.filter(
    (operation) => !(waitVisible && operation.kind === "wait" && operation.state === "blocked"),
  );
}

function cardWait(view: WorkflowProgressView): WorkflowCard["wait"] {
  if (view.manualReconciliationRequired || !["running", "blocked"].includes(view.run.state))
    return undefined;
  const wait =
    view.waits.find((item) => item.kind === "reply") ??
    view.waits.find((item) => item.kind === "sleep");
  if (!wait) return undefined;
  return {
    kind: wait.kind,
    prompt: bounded(wait.prompt, 512),
    ...(wait.dueAt !== null ? { dueAt: wait.dueAt } : {}),
    ...(wait.deadlineAt !== null ? { deadlineAt: wait.deadlineAt } : {}),
    replyToMessage: wait.requiresReplyToMessage,
    elsewhere: wait.kind === "reply" && !wait.isCurrentChannel,
  };
}

function cardResult(view: WorkflowProgressView): Pick<WorkflowCard, "result" | "reason"> {
  if (view.sensitive || !["succeeded", "failed", "cancelled"].includes(view.run.state)) return {};
  if (view.run.state === "succeeded" && view.run.result !== null) {
    const result = view.run.result;
    const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
    return {
      result: {
        kind: typeof result === "string" ? "text" : "json",
        text: bounded(text, MAX_WORKFLOW_RESULT_LENGTH),
        truncated: text.length > MAX_WORKFLOW_RESULT_LENGTH,
      },
    };
  }
  if (view.run.state === "succeeded" && view.run.resultArtifact)
    return { result: { kind: "stored" } };
  if (view.run.terminalDetail) return { reason: bounded(view.run.terminalDetail, 4_096) };
  return {};
}

export function buildWorkflowProgressCard(view: WorkflowProgressView): WorkflowCard {
  const terminal = ["succeeded", "failed", "cancelled"].includes(view.run.state);
  const counts = (value: WorkflowProgressCounts) => ({
    completed: value.completed,
    queued: value.queued,
    active: value.active,
    waiting: value.waiting,
    failed: value.failed,
    cancelled: value.cancelled,
    total: value.total,
  });
  const wait = cardWait(view);
  return {
    name: bounded(view.revision.name, 256),
    description: bounded(view.revision.metadata.description.replaceAll(/\s+/gu, " ").trim(), 1_024),
    status: presentationStatus(view),
    startedAt: view.run.startedAt ?? view.run.createdAt,
    ...(view.run.terminalAt !== null ? { endedAt: view.run.terminalAt } : {}),
    progress: counts(view.progress),
    phases: view.phases
      .slice(0, 64)
      .map((phase) => ({ name: bounded(phase.name, 256), ...counts(phase) })),
    steps: terminal
      ? []
      : visibleOperations(view)
          .slice(0, 8)
          .map((operation) => ({
            ...(operation.label ? { label: bounded(operation.label, 512) } : {}),
            kind: operation.kind === "wait" ? "wait" : "agent",
            state: operation.state,
          })),
    ...(wait ? { wait } : {}),
    ...cardResult(view),
    agents: { ...view.agents },
    ...(view.nextTriggerAt !== null ? { nextRunAt: view.nextTriggerAt } : {}),
    sensitive: view.sensitive,
  };
}
