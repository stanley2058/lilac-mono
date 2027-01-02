import { leftovers } from "../../models/redis-leftovers";
import type { CoreState, Row, WorkState } from "./state";

/** By what Redis has held, the rows and the answer of {@link leftInRedis}. Core polls for long and changes neither. */
const looked = new WeakMap<object, { readonly rows: readonly Row[]; readonly left: string[] }>();

/** What Core has left in Redis for good. Whether it trims the topics is a matter of the `delivery` scenario. */
export function leftInRedis(state: CoreState): readonly string[] {
  const rows = state.rows();
  const { revision } = state.redis.keyspace;
  const last = looked.get(revision);
  if (last?.rows === rows) return last.left;
  const left = findLeftovers(state, rows);
  looked.set(revision, { rows, left });
  return left;
}

function findLeftovers(state: CoreState, rows: readonly Row[]): string[] {
  const open = rows.filter((row) => row.state === "prepared");
  return leftovers(state.redis, {
    keptTopics: "all",
    // A reply that comes after its claim leaves the receipt of a request that the runner has taken.
    keepsReceipt: (id) => !open.some((row) => row.id === id),
  });
}

/** Whether a Redis without `appendfsync always` has lost some of what the runner has published for the request. */
export function isUnread(state: CoreState, requestId: string): boolean {
  return state.lostOutputs.has(requestId);
}

/** Whether the storage has refused something, or a stored request is damaged. An agent can then end as failed. */
export function hasLostItsStorage({ simulation, redis, blobs, unreadable }: WorkState): boolean {
  if (unreadable && unreadable.size > 0) return true;
  return simulation.databaseErrors.size > 0 || redis.refusals > 0 || (blobs?.failures ?? 0) > 0;
}

/** Whether an agent of the workflow run has said the same twice, because it went on with its prompt. */
export function isSaidTwice(state: WorkState, result: string, expected: string): boolean {
  const ofRun = [...state.requests.values()].filter(({ requestId }) =>
    requestId.startsWith("wfr:"),
  );
  // A crash cut off its answer. Core keeps what it had published, and this model says all of it again.
  const isRepeated = ofRun.some(
    ({ id }) =>
      state.model.calls.filter((call) => call.deliveryId === id && call.answer).length > 1,
  );
  if (result === "" || !isRepeated) return false;
  const once = JSON.stringify(JSON.parse(result), (_, value: unknown) => {
    if (typeof value !== "string") return value;
    const last = value.split("\n\n").at(-1)!;
    return value.split("\n\n").every((begun) => last.startsWith(begun)) ? last : value;
  });
  return once === expected;
}
