import type { Domain } from "../../engine/decisions";
import type { Simulation } from "../../engine/simulation";
import type { SimulatedRedis } from "../../models/redis";
import type { Production } from "../../production";
import { CHANNEL, USER } from "./records";
import { KNOWN_FAULTS } from "./known-faults";
import type { WorkflowTables } from "./tables";
import type { Users } from "./users";

const REPLIES: Domain = [2_000, 10, 45_000, "never"];

/** The user who answers the questions of workflows, or does not. */
export class Replies {
  /** The runs that have asked, with the clock changes until then. */
  readonly #asked = new Map<string, number>();

  constructor(
    private readonly input: {
      readonly simulation: Simulation;
      readonly eventBus: Production["eventBus"];
      readonly redis: SimulatedRedis;
      readonly tables: WorkflowTables;
      readonly users: Users;
      readonly nameOf: (runId: string) => string;
      readonly outages: boolean;
      /** Whether the run had begun and was not running at that time. */
      readonly hadBreakAt: (runId: string, time: number) => boolean;
    },
  ) {}

  answer(): void {
    const { simulation, eventBus, tables, users, nameOf } = this.input;
    const waits = tables.read<{ readonly runId: string }>(
      `SELECT run_id AS runId FROM workflow_waits WHERE match_kind = 'reply' AND state = 'pending'`,
    );
    for (const { runId } of waits) {
      if (this.#asked.has(runId)) continue;
      this.#asked.set(runId, simulation.clockChanges);
      const messageId = `message-${this.#asked.size}`;
      const delay = simulation.choose(`answer:${nameOf(runId)}`, REPLIES);
      if (delay === "never") continue;
      users.does(`replies to ${nameOf(runId)}`, Number(delay), ({ bus }) =>
        bus.publish(eventBus.lilacEventTypes.EvtAdapterMessageCreated, {
          platform: "discord",
          channelId: CHANNEL,
          messageId,
          userId: USER,
          text: "yes",
          ts: Date.now(),
        }),
      );
    }
  }

  /**
   * A wait puts a barrier into the stream after its deadline and expires once it has read that barrier. A
   * reply from before the deadline that arrives behind the barrier may still win.
   */
  possible(runId: string): ReadonlySet<boolean> {
    // The wait of a workflow also ends when an outage keeps Core from publishing its progress.
    const changes = this.input.simulation.clockChanges;
    if (this.input.outages || (this.#asked.get(runId) ?? changes) !== changes)
      return new Set([true, false]);
    const [wait] = this.input.tables.read<{ readonly deadline: number; readonly created: number }>(
      `SELECT deadline_at AS deadline, created_at AS created FROM workflow_waits WHERE run_id = '${runId}'`,
    );
    if (!wait) return new Set([false]);
    const { EvtAdapterMessageCreated: reply, EvtWorkflowWaitResolverBarrier: barrier } =
      this.input.eventBus.lilacEventTypes;
    let expiring = false;
    let missed = false;
    for (const { fields } of this.input.redis.streams.get("evt.adapter") ?? []) {
      if (fields.type !== barrier && fields.type !== reply) continue;
      // The bus never lets its own time go back, but waits go by the time in the message.
      const at = Number(JSON.parse(String(fields.data)).json.ts);
      if (fields.type === barrier && at >= wait.deadline) expiring = true;
      if (fields.type !== reply || at < wait.created || at >= wait.deadline) continue;
      if (!this.#isMissed(runId, fields.data)) return new Set(expiring ? [true, false] : [true]);
      missed = true;
    }
    return new Set(missed ? [true, false] : [false]);
  }

  /** The run did not get the message, because it was paused when the resolver read it. */
  #isMissed(runId: string, data: string | undefined): boolean {
    const { simulation, tables, users, nameOf, hadBreakAt } = this.input;
    if (!KNOWN_FAULTS.has("paused-run-misses-its-reply") || !users.pausedRuns.has(runId))
      return false;
    const decisions = tables.read<{
      readonly messageId: string;
      readonly takenBy: string;
      readonly at: number;
    }>(
      `SELECT message_id AS messageId, run_id AS takenBy, created_at AS at
       FROM workflow_adapter_event_suppressions`,
    );
    const missed = decisions.find(({ messageId }) => data?.includes(`"${messageId}"`));
    if (!missed || missed.takenBy === runId || !hadBreakAt(runId, missed.at)) return false;
    simulation.note(`excuses paused-run-misses-its-reply for ${nameOf(runId)}`);
    return true;
  }
}
