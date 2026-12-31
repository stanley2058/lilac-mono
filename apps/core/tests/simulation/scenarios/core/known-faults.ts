import type { Generation } from "../../engine/simulation";
import { leftovers } from "../../models/redis-leftovers";
import type { SubagentPrompt } from "../../models/subagents";
import type { CoreState, JobState } from "./state";

/**
 * Faults of the product that are not fixed. They end so many cases that they would hide others, so a case
 * excuses them. Remove one here with its fix.
 */
export const KNOWN_FAULTS: ReadonlySet<string> = new Set([
  // A resume tells the engine to send the prompt of the agent again when no runner holds the request at that moment.
  // After a restart the runner goes on with the request by itself. The engine then refuses its result, and the run
  // waits until its agent has been idle for ten minutes. A clock that jumps an hour ahead has the same effect, because
  // the engine then takes the runner for gone.
  "resumed-run-loses-its-result",
  // The engine takes an agent for lost whose runner has shown no life for a minute, as after a restart, and sends its
  // prompt as a new delivery. The runner has already gone on with the first one, so the second joins that run, and the
  // agent has its task twice. The engine refuses its result, which is that of the first delivery, and waits for another
  // until the agent has been idle for too long. For a subagent these are 16 hours, in which its parent waits too.
  "prompt-joins-its-own-run",
  // A database refuses the end of a subagent once, so the engine does not know what became of it and stops its run for a
  // person. Such a run has no card, and Core tells neither its parent nor a person. The parent waits for it over every
  // restart, and with it all later messages of the channel, until somebody cancels the parent.
  "subagent-in-doubt-holds-its-parent",
  // The dispatch of a workflow agent keeps its model. When that agent has to start again after the default model was
  // changed, Core asks for the new model, refuses its own request because it is not the old one, and the run fails.
  "changed-model-fails-a-repeated-agent",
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

/** Whether a run has failed because somebody has changed the model of its agents. */
export function hasOtherModel(
  { settings }: CoreState,
  { detail }: { readonly detail: string | null },
): boolean {
  if (!KNOWN_FAULTS.has("changed-model-fails-a-repeated-agent")) return false;
  const models = new Set(settings?.history.map((entry) => entry.settings.model));
  return models.size > 1 && detail === "Workflow dispatch authorization was rejected";
}

/** Whether the agent of a workflow run has got its prompt in two deliveries. */
export function hasTwoPrompts(state: CoreState, requestId: string | undefined): boolean {
  if (!KNOWN_FAULTS.has("prompt-joins-its-own-run")) return false;
  if (!requestId?.startsWith("wfr:")) return false;
  const deliveries = [...state.requests.values()].filter(
    (request) => request.requestId === requestId && request.queue === "prompt",
  );
  return deliveries.length > 1;
}

/** Whether the engine waits for an agent that has ended, because it refuses what came of the first of two prompts. */
export function waitsForEndedAgent(
  state: CoreState,
  run: { readonly state: string; readonly request: string | undefined },
): boolean {
  if (run.state !== "running" || !hasTwoPrompts(state, run.request)) return false;
  return [...state.requests.values()].every(
    ({ requestId, outcome }) => requestId !== run.request || outcome,
  );
}

/** Whether the workflow engine has refused the result of an agent, and waits for another. */
function hasLostAResult(state: CoreState, run: string): boolean {
  if (!KNOWN_FAULTS.has("resumed-run-loses-its-result")) return false;
  const lost = state.workflows
    .read<{ readonly requestId: string }>(
      `SELECT request_id AS requestId FROM workflow_request_dispatches AS dispatch
       WHERE run_id = ? AND (owner_id IS NULL OR (active = 0 AND prompt_published_at IS NULL)) AND NOT EXISTS (
         SELECT 1 FROM workflow_request_terminal_receipts AS receipt
         WHERE receipt.request_id = dispatch.request_id
       )`,
      run,
    )
    .map(({ requestId }) => state.chat.named(requestId));
  return [...state.requests.values()].some(
    ({ requestId, outcome }) => outcome?.kind === "failed" && lost.includes(requestId),
  );
}

/**
 * Whether the databases, Redis or the blob storage have refused something. The workflow engine then ends its run as
 * failed. For the blob storage, see `failed-blob-request-ends-run` of the scenario `workflow`.
 */
export function hasLostItsStorage({ simulation, redis, blobs }: CoreState): boolean {
  return simulation.databaseErrors.size > 0 || redis.refusals > 0 || (blobs?.failures ?? 0) > 0;
}

/** Whether the run waits in vain for the end of an agent that has ended. */
export function waitsInVain(state: CoreState, run: string): boolean {
  if (hasLostAResult(state, run)) return true;
  return state.workflows
    .read<{ readonly requestId: string }>(
      `SELECT request_id AS requestId FROM workflow_operations
       WHERE run_id = ? AND kind = 'agent' AND state IN ('dispatched', 'running') AND request_id IS NOT NULL`,
      run,
    )
    .map(({ requestId }) => state.chat.named(requestId))
    .some((request) => waitsForEndedAgent(state, { state: "running", request }));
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

