import { formatJobWakeText } from "@stanley2058/lilac-execution/jobs/job-events";
import type { JobService } from "@stanley2058/lilac-execution/jobs/job-service";
import { nativeThreadId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import { Result } from "better-result";
import type { RequestPipeline } from "./request-pipeline";

/** Tells the agent about its background jobs, over the surface that started them. */
export function startJobWakes(
  jobs: JobService,
  pipeline: Pick<RequestPipeline, "agentRunner" | "native" | "router">,
): void {
  jobs.startWakes({
    isSessionBusy: (sessionId) => pipeline.agentRunner?.isSessionBusy(sessionId) ?? true,
    port: {
      deliver: async ({ wakeId, sessionId, jobs }) => {
        const owner = jobs[0];
        if (owner?.platform === "native" && pipeline.native) {
          return pipeline.native.deliverJobWake({
            wakeId,
            threadId: nativeThreadId(sessionId),
            userId: owner.userId,
            text: formatJobWakeText(jobs),
          });
        }
        if (owner?.platform === "discord" && pipeline.router) {
          return pipeline.router.publishJobWake({
            wakeId,
            sessionId,
            origins: jobs.map(({ originMessageId, userId }) => ({
              messageId: originMessageId,
              userId,
            })),
            promptText: formatJobWakeText(jobs),
          });
        }
        return Result.ok("unavailable");
      },
    },
  });
}
