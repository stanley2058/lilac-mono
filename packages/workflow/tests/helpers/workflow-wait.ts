import type { DurableWorkflowStore } from "../../src/durable-workflow-store";
import { sha256 } from "../../src/workflow-definition";
import type { WorkflowWait } from "../../src/workflow-domain";
import { operation, revision, run } from "./workflow-records";

export function replyMatch(
  overrides: Partial<Extract<WorkflowWait["match"], { kind: "reply" }>> = {},
): WorkflowWait["match"] {
  return {
    kind: "reply",
    platform: "discord",
    channelId: "channel-1",
    messageId: null,
    fromUserId: "user-1",
    ...overrides,
  };
}

export function pendingWait(
  overrides: Partial<WorkflowWait> & Pick<WorkflowWait, "match">,
): WorkflowWait {
  const { match, dueAt = null, createdAt = 3 } = overrides;
  return {
    runId: "run-1",
    operationId: "wait-1",
    state: "pending",
    matchKey: match.kind === "sleep" ? `sleep:${dueAt}` : `${match.platform}:${match.channelId}`,
    dueAt,
    deadlineAt: null,
    resolverCursor: null,
    result: null,
    resolvedBy: null,
    claimedBy: null,
    claimedAt: null,
    createdAt,
    updatedAt: createdAt,
    resolvedAt: null,
    ...overrides,
  };
}

export function createRunAndWait(
  store: DurableWorkflowStore,
  input: {
    runId: string;
    operationId: string;
    wait: Omit<WorkflowWait, "runId" | "operationId">;
  },
): void {
  const revisionId = `revision-${input.runId}`;
  store.createInvocation({
    revision: {
      ...revision(revisionId),
      normalizedPath: `${input.runId}.js`,
      sourceSha256: sha256(input.runId),
      createdAt: 1,
    },
    run: { ...run(input.runId, revisionId), createdAt: 1, updatedAt: 1 },
  });
  store.tryClaimRun({ runId: input.runId, claimerId: "engine", now: 3 });
  store.createOperation(
    {
      ...operation(input.runId, input.operationId),
      label: "wait",
      kind: "wait",
      state: "blocked",
      createdAt: 3,
      startedAt: 3,
      updatedAt: 3,
    },
    "engine",
  );
  store.createWait({ ...input.wait, runId: input.runId, operationId: input.operationId }, "engine");
}
export async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for workflow state");
    // test-wait-justification: polls for state written by independently scheduled workflow and bus workers
    await Bun.sleep(5);
  }
}
