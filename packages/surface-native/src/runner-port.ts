import type { ModelMessage } from "ai";
import type { Result } from "better-result";
import type { HistoryProviderState } from "@stanley2058/lilac-agent";
import type {
  CoreConfig,
  DurableResolvedModelRequest,
  ModelReasoningEffort,
  ResolvedModelPlan,
} from "@stanley2058/lilac-utils";
import type { SessionSafetyMode } from "@stanley2058/lilac-surface-contracts/session-policy";

export type NativeRunnerRequest = {
  readonly requestId: string;
  readonly requestDeliveryId: string;
  readonly sessionId: string;
  readonly raw: unknown;
};

export type NativeRunnerLifecycle = {
  compacted?(requestId: string, messages: readonly ModelMessage[]): void;
  waiting?(request: Pick<NativeRunnerRequest, "requestId" | "raw">, waiting: boolean): void;
  rejected?(requestDeliveryId: string): Promise<Result<void, Error>>;
  validate(request: NativeRunnerRequest): Result<
    {
      readonly safetyMode: SessionSafetyMode;
      readonly resolvedModelRequest?: DurableResolvedModelRequest;
      readonly historyProviderState?: HistoryProviderState;
    },
    Error
  >;
  settled(
    request: NativeRunnerRequest,
    outcome: "completed" | "failed" | "cancelled",
  ): Promise<Result<void, Error>>;
};

export type ResolveNativeRunModel = (input: {
  cfg: CoreConfig;
  runProfile: "primary";
  requestModelOverride?: string;
  reasoningOverride?: ModelReasoningEffort;
}) => Result<ResolvedModelPlan, Error>;
