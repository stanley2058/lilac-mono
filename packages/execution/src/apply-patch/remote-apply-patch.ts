import {
  applyPatch,
  ApplyPatchCancelled,
  ApplyPatchOperationError,
  type ApplyPatchError,
} from "@stanley2058/lilac-coding-tools/apply-patch";
import type { Result } from "better-result";

import { DEFAULT_FS_DENY_PATHS } from "../fs/deny-paths";
import { sshRunner } from "../ssh/ssh-runner";

const TIMEOUT_MS = 10 * 60 * 1000;

export async function remoteApplyPatch(params: {
  host: string;
  cwd: string;
  patchText: string;
  signal?: AbortSignal;
  dangerouslyAllow?: boolean;
}): Promise<Result<string, ApplyPatchError>> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const applied = await applyPatch({
    baseDir: params.cwd,
    patchText: params.patchText,
    denyPaths: params.dangerouslyAllow === true ? [] : DEFAULT_FS_DENY_PATHS,
    runner: sshRunner(params.host),
    signal: params.signal ? AbortSignal.any([params.signal, timeout]) : timeout,
  });
  // The runner only knows that it was told to stop. Its message names the files that it changed.
  return applied.mapError((error) => {
    if (!ApplyPatchCancelled.is(error) || !timeout.aborted || params.signal?.aborted) return error;
    return new ApplyPatchOperationError({
      operation: "applying the patch",
      cause: error,
      message: `The patch on ${params.host} timed out after ${TIMEOUT_MS / 1000}s: ${error.message}`,
    });
  });
}
