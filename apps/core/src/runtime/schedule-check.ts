import { executeBash, type BashToolOutput } from "@stanley2058/lilac-execution/bash";
import { getGithubEnvForBash } from "@stanley2058/lilac-surface-github/github-auth";
import { SCHEDULE_LIMITS } from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import type { RunScheduleCheck } from "@stanley2058/lilac-workflow/schedules/schedule-service";

function describeExecutionError(error: NonNullable<BashToolOutput["executionError"]>): string {
  switch (error.type) {
    case "blocked":
      return `Bash safety blocked it: ${error.reason}`;
    case "timeout":
      return `It ran longer than ${error.timeoutMs / 1000} seconds.`;
    case "aborted":
      return "It was stopped.";
    case "exception":
      return error.message;
  }
}

/** Runs a check with the Bash safety rules and credentials of the bash tool, outside any request. */
export const runScheduleCheck: RunScheduleCheck = async (check, signal) => {
  const { stdout, stderr, exitCode, executionError } = await executeBash(
    { command: check.command, cwd: check.cwd, timeoutMs: SCHEDULE_LIMITS.checkTimeoutMs },
    {
      environmentProvider: getGithubEnvForBash,
      abortSignal: signal,
      outputConfig: {
        maxPreviewBytes: SCHEDULE_LIMITS.checkOutputBytes,
        artifactTtlMs: 0,
        artifactMaxBytesPerSession: 0,
      },
    },
  );
  const output = [stdout, stderr].filter(Boolean).join("\n");
  if (!executionError) return { exitCode, output };
  return {
    exitCode: null,
    output: [describeExecutionError(executionError), output].filter(Boolean).join("\n"),
  };
};
