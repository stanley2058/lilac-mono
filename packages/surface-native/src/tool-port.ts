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
