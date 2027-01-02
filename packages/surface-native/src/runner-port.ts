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
import {
  NativeStoreFailure,
  type NativeStoreFailureCode,
} from "@stanley2058/lilac-native-store/errors";
import { StoredMessageValidationError } from "@stanley2058/lilac-transcript/transcript-persistence-codec";
import {
  CorruptPersistedFields,
  MalformedSerialization,
  UnsupportedVersion,
} from "@stanley2058/lilac-utils";

export type NativeRunnerRequest = {
  readonly requestId: string;
  readonly requestDeliveryId: string;
  readonly sessionId: string;
  readonly raw: unknown;
};

const REFUSALS: Readonly<Record<NativeStoreFailureCode, boolean>> = {
  "not-found": true,
  forbidden: true,
  conflict: true,
  stale: true,
  invalid: true,
  sqlite: false,
};

/** Whether `validate` turns the request down for good. Any other error only says that a store could not be read now. */
export function isNativeRefusal(error: Error): boolean {
  if (NativeStoreFailure.is(error)) return REFUSALS[error.code];
  return (
    CorruptPersistedFields.is(error) ||
    MalformedSerialization.is(error) ||
    UnsupportedVersion.is(error) ||
    StoredMessageValidationError.is(error)
  );
}

export type NativeRunnerLifecycle = {
  compacted?(requestId: string, messages: readonly ModelMessage[]): void;
  waiting?(request: Pick<NativeRunnerRequest, "requestId" | "raw">, waiting: boolean): void;
  rejected?(requestDeliveryId: string): Promise<Result<void, Error>>;
  validate(request: NativeRunnerRequest): Result<
    {
      readonly createdAt?: number;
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
