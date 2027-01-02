import { cardOf } from "../../models/native-history";
import { Deadlines } from "../core/deadline";
import type { Check } from "../core/state";
import { TERMINAL, type WorkflowTables } from "../workflow/tables";
import type { Scene } from "../client/scene";
import { hasMissedWorkflowEvents } from "./losses";
import type { NativeState } from "./state";

type Shown = {
  readonly id: string;
  readonly state: string;
  readonly thread: string;
  readonly message: string | null;
};

const ON_NATIVE = `
  SELECT run.run_id AS id, run.state, json_extract(run.progress_target_json, '$.channelId') AS thread,
    json_extract(card.message_ref_json, '$.messageId') AS message
  FROM workflow_runs AS run LEFT JOIN workflow_surface_bindings AS card ON card.run_id = run.run_id
  WHERE json_extract(run.progress_target_json, '$.platform') = 'native' ORDER BY run.created_at, run.rowid`;

/** The card of a run ends with it, and a conversation is marked as long as a run works for it. */
export class RunViews implements Check {
  readonly #deadlines: Deadlines;
  readonly #marks: Deadlines;
  /** When each run was first stored. */
  readonly #since = new Map<string, number>();
  #isResting = false;

  constructor(
    private readonly state: NativeState,
    private readonly tables: WorkflowTables,
    private readonly scene: () => Scene,
  ) {
    this.#deadlines = new Deadlines(state.simulation);
    this.#marks = new Deadlines(state.simulation);
  }

  #linesOf(threadId: string): ReadonlyMap<string, string> {
    const { turns } = this.state.history.latest(threadId);
    return new Map(turns.flatMap(({ messages }) => [...messages]));
  }

  check(): void {
    if (!this.state.live?.generation.alive) return;
    for (const run of this.tables.read<Shown>(ON_NATIVE)) {
      if (!this.#since.has(run.id)) this.#since.set(run.id, this.state.simulation.now);
      this.#requireCard(run);
    }
    if (this.#isResting) this.requireMarks();
  }

  #requireCard({ id, state, thread, message }: Shown): void {
    const { history, simulation } = this.state;
    if (!message || !TERMINAL.has(state) || history.threads.get(thread)?.deleted !== false) return;
    // A rewind takes the card away with the turn that it is in.
    const line = this.#linesOf(thread).get(message);
    this.#deadlines.require(id, line === undefined || line.includes(cardOf(state)), () =>
      simulation.violation({
        invariant: "card-ends-with-its-run",
        operation: state,
        detail: `A run is ${state}, but its card says ${line}`,
      }),
    );
  }

  #hasMissed({ id }: Shown): boolean {
    return hasMissedWorkflowEvents(this.state, this.#since.get(id) ?? this.state.simulation.now);
  }

  /** From when nothing else waits any more. */
  requireMarks(): void {
    this.#isResting = true;
    const runs = this.tables.read<Shown>(ON_NATIVE);
    const isActive = ({ state }: Shown): boolean => !TERMINAL.has(state);
    const wrong = new Map<string, string>();
    for (const session of this.scene().live) {
      if (session.client?.connectionState !== "online") continue;
      for (const { id, hasActiveWorkflow = false } of session.list?.threads ?? []) {
        const own = runs.filter(({ thread }) => thread === id);
        if (hasActiveWorkflow === own.some(isActive)) continue;
        // Only a run that the page should show can be one that it has missed the start of.
        const causes = hasActiveWorkflow ? own : own.filter(isActive);
        if (!causes.some((run) => this.#hasMissed(run)))
          wrong.set(`${session.generation.id} ${id}`, hasActiveWorkflow ? "stays" : "is missing");
      }
    }
    for (const key of this.#marks.open)
      if (!wrong.has(key)) this.#marks.require(key, true, () => {});
    for (const [key, operation] of wrong)
      this.#marks.require(key, false, () =>
        this.state.simulation.violation({
          invariant: "mark-of-a-workflow-is-true",
          operation,
          detail: `The mark of an active workflow ${operation} for ${key}`,
        }),
      );
  }

  unfinished(): readonly string[] {
    return this.#marks.open.map((key) => `the mark for ${key} is wrong`);
  }
}
