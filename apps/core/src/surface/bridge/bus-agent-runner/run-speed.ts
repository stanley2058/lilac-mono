/**
 * Measures time to first model output and output tokens per second for one run.
 *
 * Tool time is the wall time during which at least one tool runs or the run waits on an async
 * tool result, such as a deferred subagent or a pending question.
 */
export function createRunSpeedTracker(now: () => number = Date.now) {
  const tools = new Set<string>();
  let idle = false;
  let busySince: number | undefined;
  let completedToolMs = 0;
  let firstRequestSentAt: number | undefined;
  let requestSentAt: number | undefined;
  let ttftMs: number | undefined;
  let lastTurnEndAt: number | undefined;
  let toolMsAtLastTurnEnd = 0;

  const toolMs = (at: number) =>
    completedToolMs + (busySince === undefined ? 0 : Math.max(0, at - busySince));
  const update = () => {
    const busy = idle || tools.size > 0;
    if (busy && busySince === undefined) {
      busySince = now();
      return;
    }
    if (busy || busySince === undefined) return;
    completedToolMs = toolMs(now());
    busySince = undefined;
  };

  return {
    /** A model request left for the provider; TTFT uses the latest send before first output. */
    requestSent() {
      requestSentAt = now();
      firstRequestSentAt ??= requestSentAt;
    },
    /** The model emitted text, reasoning, a tool call, or any other stream output. */
    modelOutput() {
      if (ttftMs !== undefined || requestSentAt === undefined) return;
      ttftMs = now() - requestSentAt;
    },
    toolStarted(toolCallId: string) {
      tools.add(toolCallId);
      update();
    },
    toolEnded(toolCallId: string) {
      tools.delete(toolCallId);
      update();
    },
    enterIdleWait() {
      idle = true;
      update();
    },
    /** A new model turn or the end of the wait loop means every earlier wait is over. */
    resume() {
      idle = false;
      tools.clear();
      update();
    },
    turnEnded() {
      lastTurnEndAt = now();
      toolMsAtLastTurnEnd = toolMs(lastTurnEndAt);
    },
    measure(outputTokens: number | undefined): {
      ttftMs: number | null;
      tokensPerSecond: number | null;
    } {
      if (ttftMs === undefined || firstRequestSentAt === undefined) {
        return { ttftMs: null, tokensPerSecond: null };
      }
      if (typeof outputTokens !== "number" || lastTurnEndAt === undefined) {
        return { ttftMs, tokensPerSecond: null };
      }
      const wallMsWithoutToolTime = lastTurnEndAt - firstRequestSentAt - toolMsAtLastTurnEnd;
      const tokensPerSecond =
        wallMsWithoutToolTime > 0 ? outputTokens / (wallMsWithoutToolTime / 1000) : null;
      return {
        ttftMs,
        tokensPerSecond:
          tokensPerSecond !== null && Number.isFinite(tokensPerSecond) ? tokensPerSecond : null,
      };
    },
  };
}
