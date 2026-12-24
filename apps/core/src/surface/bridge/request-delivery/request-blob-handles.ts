import type { BlobDeleteError, BlobHandleV1, BlobStore } from "@stanley2058/lilac-blob-storage";
import { Result, TaggedError, type Result as ResultType } from "better-result";

export class DiscordRequestBlobCleanupFailed extends TaggedError(
  "DiscordRequestBlobCleanupFailed",
)<{
  readonly failures: readonly BlobDeleteError[];
  readonly objectIds: readonly string[];
  readonly message: string;
}> {}

export async function deleteRequestBlobHandles(
  blobStore: Pick<BlobStore, "delete">,
  handles: readonly BlobHandleV1[],
): Promise<ResultType<void, DiscordRequestBlobCleanupFailed>> {
  const distinctHandles = new Map(handles.map((handle) => [handle.objectId, handle]));
  const deletions = await Promise.all(
    [...distinctHandles.values()].map(async (handle) => {
      return blobStore.delete(handle);
    }),
  );
  const failures = deletions.flatMap((deleted) =>
    deleted.match<BlobDeleteError[]>({ ok: () => [], err: (error) => [error] }),
  );
  return failures.length === 0
    ? Result.ok(undefined)
    : Result.err(
        new DiscordRequestBlobCleanupFailed({
          failures,
          objectIds: [...distinctHandles.keys()],
          message: "Discord request input handle cleanup failed",
        }),
      );
}
