import type { SimulatedRedis } from "./redis";
import { compareStreamIds, parseStreamId } from "./redis-streams";

export const NATIVE_OUTPUT = "evt.native.output";

/** As superjson writes it. */
export type StoredOutput = { readonly json: { readonly requestId: string } };

/** Whether Core still has to take output into the history: that of one request, or any. */
export function hasUnreadOutput(redis: SimulatedRedis, requestId?: string): boolean {
  const { entries = [], groups } = redis.keyspace.stream(redis.streamKey(NATIVE_OUTPUT)) ?? {};
  const readers = [...(groups?.values() ?? [])];
  const isNew = (id: string): boolean =>
    readers.some(({ lastDelivered }) => compareStreamIds(parseStreamId(id), lastDelivered) > 0);
  const pending = new Set(readers.flatMap((reader) => reader.pending.map(({ id }) => id)));
  const newest = entries.at(-1);
  if (!newest || (pending.size === 0 && !isNew(newest.id))) return false;
  if (requestId === undefined) return true;
  return entries.some(({ id, fields }) => {
    if (!pending.has(id) && !isNew(id)) return false;
    return (JSON.parse(fields.data!) as StoredOutput).json.requestId === requestId;
  });
}
