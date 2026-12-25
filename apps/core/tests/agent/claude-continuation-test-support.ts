import { type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { Result, type Result as ResultType } from "better-result";
import type {
  ClaudeNativeAttemptObservation,
  ClaudeNativeSessionStart,
  MaterializedClaudeCodeRun,
} from "@stanley2058/lilac-claude-code-bridge";

export function resultValue<T, E>(result: ResultType<T, E>): T {
  if (result.status === "error") throw result.error;
  return result.value;
}

export const inertClaudeControl: MaterializedClaudeCodeRun["control"] = {
  inject: () => false,
  interruptResult: async () => Result.ok(false),
  clearResult: () => Result.ok(),
};

export function fakeMaterializedRun(
  start: ClaudeNativeSessionStart,
  modelId = "sonnet",
): MaterializedClaudeCodeRun {
  if (start.mode === "ephemeral") throw new Error("persistent test run cannot be ephemeral");
  const model = new MockLanguageModelV4({ modelId });
  const observation: ClaudeNativeAttemptObservation = {
    requestedSessionId: start.sessionId,
    sourceSessionId: start.mode === "fork" ? start.baseSessionId : null,
    initSessionId: start.sessionId,
    resultSessionId: start.sessionId,
    contextTokens: 120,
    contextMaxTokens: 1_000,
    requiredObservabilityError: null,
  };
  return {
    agentModel: model,
    continuationModel: model,
    createUtilityModelResult: () => Result.ok(model),
    control: inertClaudeControl,
    nativeSession: {
      getObservation: () => observation,
      waitForObservation: async () => observation,
      finalizeResult: async () =>
        Result.ok({
          status: "promotable",
          issues: [],
          observations: observation,
          candidate: { sessionId: start.sessionId, cwd: "/workspace", lastModified: 100 },
        }),
    },
    dispose: async () => {},
    async disposeResult() {
      await this.dispose();
      return Result.ok();
    },
  };
}

export function prepareContext(messages: readonly ModelMessage[]) {
  const model = new MockLanguageModelV4({ modelId: "claude-code/test" });
  return {
    canonicalMessages: [...messages],
    fullBudgetView: [...messages],
    runtime: {
      model,
      modelSpecifier: "claude-code/test",
      executionMode: "provider-tools" as const,
      streamTextMaxRetries: 0,
    },
    payload: { mode: "full" as const },
    transformContext: { system: "test", tools: {} },
  };
}
