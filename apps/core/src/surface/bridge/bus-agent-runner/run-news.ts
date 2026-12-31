import type { ModelMessage } from "ai";
import { Result } from "better-result";
import type { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import type { createLogger } from "@stanley2058/lilac-utils";
import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { preserveToolPanic } from "@stanley2058/lilac-utils/tool-result-adapters";
import type { WorkflowLiveParentBridge } from "@stanley2058/lilac-workflow/workflow-live-parent-bridge";
import { projectBusAgentRunnerError } from "./errors";

type LiveParentSession = ReturnType<WorkflowLiveParentBridge["registerParent"]>;

/** The part of a conversation that a model has answered. */
export function answeredMessages(messages: readonly ModelMessage[]): readonly ModelMessage[] {
  return messages.slice(0, messages.findLastIndex(({ role }) => role === "assistant") + 1);
}

/**
 * What a run has read of its subagents and jobs. The stores hear of it only once the conversation
 * that contains it is stored, so that a run which starts over is told again.
 */
export class RunNews {
  readonly #readJobs = new Set<string>();

  constructor(
    private readonly input: {
      readonly liveParent: () => LiveParentSession | undefined;
      readonly jobs: Pick<JobService, "acknowledgeEvents"> | undefined;
      readonly logger: Pick<ReturnType<typeof createLogger>, "warn">;
    },
  ) {}

  get readJobs(): ReadonlySet<string> {
    return this.#readJobs;
  }

  readJobEvents(jobIds: readonly string[]): void {
    for (const jobId of jobIds) this.#readJobs.add(jobId);
  }

  /** Call the result once the conversation as it is now is stored. */
  capture(): () => void {
    const liveParent = this.input.liveParent();
    const runIds = liveParent?.listRead() ?? [];
    const jobIds = [...this.#readJobs];
    return () => {
      const acknowledged = Result.try({
        try: () => liveParent?.acknowledge(runIds),
        catch: captureError,
      });
      if (acknowledged.isErr()) {
        const cause = preserveToolPanic(acknowledged.error.cause);
        const failure = projectBusAgentRunnerError(cause, "Report acknowledgement failed");
        this.input.logger.warn("read subagent reports were not acknowledged", {
          runIds,
          error: failure.message,
        });
      }
      const acknowledgedJobs = this.input.jobs?.acknowledgeEvents(jobIds) ?? true;
      if (acknowledgedJobs) for (const jobId of jobIds) this.#readJobs.delete(jobId);
    };
  }
}
