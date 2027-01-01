import { formatRuntimeErrorForLog } from "@stanley2058/lilac-utils/runtime-error-format";

/** What the surfaces, the Redis connections of the bus and the blob store give once they are closed. */
const CLOSED_TAGS = new Set(["SurfaceUnavailable", "RedisConnectionPoolClosed", "BlobStoreClosed"]);
/** ioredis and bun:sqlite name it only in the text. */
const CLOSED_MESSAGES = new Set(["Connection is closed.", "Cannot use a closed database"]);

/** Whether the work ended because a surface, Redis or a store that it uses is closed. */
export function isClosedPartError(error: Error): boolean {
  const { causes } = formatRuntimeErrorForLog(error, "Opaque error");
  return [{ tag: error.name, message: error.message }, ...causes].some(
    ({ tag, message }) => CLOSED_TAGS.has(tag) || CLOSED_MESSAGES.has(message),
  );
}
