import type { Generation } from "../../engine/simulation";
import { leftovers } from "../../models/redis-leftovers";
import type { SubagentPrompt } from "../../models/subagents";
import type { CoreState, JobState } from "./state";

/**
 * Faults of the product that are not fixed. They end so many cases that they would hide others, so a case
 * excuses them. Remove one here with its fix.
 */
export const KNOWN_FAULTS: ReadonlySet<string> = new Set([
  // A database refuses the end of a subagent once, so the engine does not know what became of it and stops its run for a
  // person. Such a run has no card, and Core tells neither its parent nor a person. The parent waits for it over every
  // restart, and with it all later messages of the channel, until somebody cancels the parent.
  "subagent-in-doubt-holds-its-parent",
]);

/** What Core has left in Redis for good. Whether it trims the topics is a matter of the `delivery` scenario. */
export function leftInRedis(state: CoreState): readonly string[] {
  const open = state.rows().filter((row) => row.state === "prepared");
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

/**
 * Whether the databases, Redis or the blob storage have refused something. The workflow engine then ends its run as
 * failed. For the blob storage, see `failed-blob-request-ends-run` of the scenario `workflow`.
 */
export function hasLostItsStorage({ simulation, redis, blobs }: CoreState): boolean {
  return simulation.databaseErrors.size > 0 || redis.refusals > 0 || (blobs?.failures ?? 0) > 0;
}

/** Whether an agent of the workflow run has said the same twice, because it went on with its prompt. */
export function isSaidTwice(state: CoreState, result: string, expected: string): boolean {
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

