import type { SecretRequestContent } from "@stanley2058/lilac-client-protocol";
import type { Result } from "better-result";
import type { ServerToolFailure } from "@stanley2058/lilac-plugin-runtime";
import type { ResourceAccess } from "@stanley2058/lilac-transcript/resource";
import type { RequestContext } from "@stanley2058/lilac-surface-contracts/server-tool";
import type {
  SurfaceAdapter,
  SurfaceOperationResult,
} from "@stanley2058/lilac-surface-contracts/adapter";

export type NativeAttachmentOutput = (
  context: RequestContext,
  input: {
    filename: string;
    mediaType: string;
    bytes: Uint8Array;
  },
) => Promise<Result<void, ServerToolFailure>>;

export type NativeAdapterForContext = (
  context: RequestContext,
) => SurfaceOperationResult<SurfaceAdapter>;

export type NativeResourceAccessForContext = (
  context: RequestContext | undefined,
) => ResourceAccess | undefined;

export type NativeSecretRequestOutcome =
  | { readonly status: "saved"; readonly files: Readonly<Record<string, string>> }
  | { readonly status: "declined" | "cancelled" | "expired" };

export type NativeSecretRequestPort = (input: {
  readonly threadId: string;
  readonly requestId: string;
  readonly userId: string;
  readonly content: SecretRequestContent;
  readonly signal?: AbortSignal;
}) => Promise<Result<NativeSecretRequestOutcome, Error>>;
