import type { Generation } from "../../engine/simulation";
import type { HistoryTurn } from "../../models/native-history";
import { scheduleCardOf } from "../../models/native-history";
import type { ScheduleRow, ScheduleRows } from "../../models/schedule-rows";
import type { RunAttempt, SimulatedSchedules } from "../../models/schedules";
import { Deadlines } from "../core/deadline";
import type { Check } from "../core/state";
import type { Scene } from "../client/scene";
import { keepsItsCard } from "./schedule-defects";
import { inputOf, sessionOf, threadIn } from "./schedule-reach";
import type { NativeState } from "./state";

/** A turn shows the card of a run only with what its agent says, and the list shows where a schedule is active. */
export class ScheduleViews implements Check {
  readonly #deadlines: Deadlines;
  readonly #closed = new Set<string>();
  /** The turns that have shown more than the card of their run. */
  readonly #spoken = new Set<string>();
  /** The schedules that Core has to end, because their conversation was put away in this life of it. */
  readonly #ending = new Map<string, Generation>();

  constructor(
    private readonly state: NativeState,
    private readonly schedules: SimulatedSchedules,
    private readonly rows: ScheduleRows,
    private readonly scene: () => Scene,
  ) {
    this.#deadlines = new Deadlines(state.simulation);
  }

  check(): void {
    const rows = this.rows.all();
    this.#followClosed(rows);
    this.#requireEnds(rows);
    this.#requireFlags(rows);
    for (const attempt of this.#accepted()) this.#requireCard(attempt, false);
  }

  /** Once nothing waits any more. */
  checkRest(): void {
    for (const attempt of this.#accepted()) this.#requireCard(attempt, true);
  }

  #accepted(): readonly RunAttempt[] {
    return this.schedules.attempts.filter(
      ({ outcome, platform }) => outcome === "accepted" && platform === "native",
    );
  }

  #violation(invariant: string, operation: string, detail: string): never {
    return this.state.simulation.violation({ invariant, operation, detail });
  }

  #followClosed(rows: readonly ScheduleRow[]): void {
    const { core, history } = this.state;
    for (const { id, archived, deleted } of history.threads.values()) {
      const isClosed = archived || deleted;
      if (!isClosed) this.#closed.delete(id);
      if (!isClosed || this.#closed.has(id)) continue;
      this.#closed.add(id);
      for (const row of rows)
        if (row.session === sessionOf(id) && core?.alive) this.#ending.set(row.id, core);
    }
  }

  #requireEnds(rows: readonly ScheduleRow[]): void {
    for (const [id, core] of this.#ending) {
      const row = rows.find((candidate) => candidate.id === id);
      const isOver = !row || (row.state === "ended" && !row.pending);
      // The next life finds out when the schedule is due, and so does this one after a failure of the database.
      if (isOver || !core.alive || core.failedStatements.length > 0) {
        this.#ending.delete(id);
        this.#deadlines.require(`${id} ends`, true, () => undefined);
        continue;
      }
      this.#deadlines.require(`${id} ends`, false, () =>
        this.#violation(
          "schedule-ends-with-its-conversation",
          row.state,
          `${row.name} is ${row.state}, although its conversation is put away`,
        ),
      );
    }
  }

  #turnOf(wakeId: string): HistoryTurn | undefined {
    const input = inputOf(this.state, wakeId);
    if (!input?.turnId || this.state.history.thread(input.threadId).deleted) return undefined;
    return this.state.history.latest(input.threadId).turns.find(({ id }) => id === input.turnId);
  }

  #requireCard({ wakeId, name, text }: RunAttempt, isOver: boolean): void {
    const turn = this.#turnOf(wakeId);
    const input = inputOf(this.state, wakeId);
    if (!turn || !input) return;
    const card = turn.messages.get(input.messageId);
    const note = /<schedule_note>\n(.*)\n<\/schedule_note>/su.exec(text)?.[1] ?? "";
    const isOpening = input.mode !== "steer";
    const others = [...turn.messages.keys()].filter((id) => id !== input.messageId);
    if (others.length > 0) this.#spoken.add(turn.id);
    if (card !== undefined) {
      if (card !== `${isOpening ? "system" : "user"}: ${scheduleCardOf(name, note)}`)
        this.#violation("scheduled-run-has-its-card", "other", `${name} is shown as ${card}`);
      if (isOver && isOpening && others.length === 0 && !keepsItsCard(turn, this.#spoken))
        this.#violation("silent-run-leaves-no-trace", "card", `${name} has a card without a word`);
      return;
    }
    // A run that has joined shows its card at once, and one of its own with the first word of the agent.
    const isShown = isOpening ? others.length > 0 : isOver && input.state === "admitted";
    if (isShown)
      this.#violation(
        "scheduled-run-has-its-card",
        input.mode,
        `Turn ${turn.position} has the run of ${name}, but does not show it`,
      );
  }

  #requireFlags(rows: readonly ScheduleRow[]): void {
    const active = new Set(
      rows
        .filter(({ state, platform }) => state === "active" && platform === "native")
        .map(({ session }) => threadIn(session)),
    );
    const scene = this.scene();
    for (const session of scene.live) {
      const isOnline = session.client?.connectionState === "online" && session.browser.onLine;
      for (const { id, hasActiveSchedule = false } of session.list?.threads ?? []) {
        const isRight =
          !isOnline || scene.isFrozen(session) || hasActiveSchedule === active.has(id);
        this.#deadlines.require(`${session.generation.id} shows ${id}`, isRight, () =>
          this.#violation(
            "page-shows-active-schedules",
            active.has(id) ? "active" : "none",
            `${session.generation.id} shows ${scene.nameOf(id)} ${hasActiveSchedule ? "with" : "without"} an active schedule`,
          ),
        );
      }
    }
  }
}
