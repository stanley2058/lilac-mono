import { expect, test } from "bun:test";
import { Result } from "better-result";
import { createTestAnswers } from "../../../../../packages/request-delivery/tests/helpers/answer-store";
import { recordInterruptedWork } from "../../../src/surface/bridge/bus-agent-runner/interrupted-work";
import { createTargetFixture } from "../../tools/agent-target-fixture";
import { idleJobs } from "./bus-agent-runner-test-support";

test("expiry preserves child states and unknown job outcomes before suppressing delivery", () => {
  const fixture = createTargetFixture();
  const { answers, database } = createTestAnswers();
  try {
    const subagent = { parentSessionId: "parent" };
    const active = fixture.seedRun({ id: "active", subagent });
    const finished = { result: "done" };
    const pending = fixture.seedRun({ id: "pending", subagent, finished });
    const read = fixture.seedRun({ id: "read", subagent, finished });
    const jobs = idleJobs({
      activeAwaitJobs: () => Result.ok([{ jobId: "await", status: "running" }]),
    });
    const input = {
      requestId: "parent-request",
      sessionId: "parent",
      answers,
      store: fixture.store,
      jobs,
      read: [read.runId],
    };
    recordInterruptedWork(input).unwrap();
    fixture.store.cancelLiveParentRunsAndSuppress({
      parentRequestId: input.requestId,
      detail: "parent request expired",
      now: Date.now(),
    });
    recordInterruptedWork(input).unwrap();
    const notices = answers.pendingDisruptions("parent").unwrap();
    expect(notices).toHaveLength(3);
    const text = (key: string) => notices.find((notice) => notice.key === key)?.text;
    expect(text(`child:${active.runId}`)).toContain("running");
    expect(text(`child:${pending.runId}`)).toContain("A result was recorded");
    expect(text(`child:${read.runId}`)).toBeUndefined();
    expect(text("job:await")).toContain("outcome is unknown");
  } finally {
    fixture.close();
    database.close();
  }
});
