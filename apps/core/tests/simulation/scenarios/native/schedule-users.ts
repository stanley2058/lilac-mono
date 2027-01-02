import type { Domain } from "../../engine/decisions";
import type { ScheduleRow, ScheduleRows } from "../../models/schedule-rows";
import type { SimulatedSchedules } from "../../models/schedules";
import type { ClientSession } from "../../models/native-client";
import type { ScheduleSummary } from "../../native-production";
import type { Scene } from "../client/scene";
import type { Check } from "../core/state";
import { threadIn } from "./schedule-reach";
import type { SecondThoughts } from "./second-thoughts";
import type { NativeState } from "./state";

const ACTS: Domain = ["nothing", "look", "pause", "resume", "run", "delete"];
const DELAYS: Domain = [3_000, 0, 20_000, 70_000];

type Plan = { readonly schedule: string; readonly act: string };
type Version = { readonly rows: readonly ScheduleRow[]; readonly at: number };

function summaryOf(row: ScheduleRow): string {
  const times = [row.nextRunAt, row.expiresAt].filter((time) => time !== null);
  const next = row.state === "active" && times.length > 0 ? Math.min(...times) : undefined;
  return JSON.stringify([
    row.id,
    row.name,
    row.state,
    next,
    row.runRequestedAt !== null || row.pending !== null,
  ]);
}

/** Users who look at the schedules of Core on a page, and change them there. */
export class ScheduleUsers implements Check {
  readonly #offered = new Set<string>();
  readonly #plans = new Set<Plan>();
  readonly #versions: Version[] = [];

  constructor(
    private readonly state: NativeState,
    private readonly schedules: SimulatedSchedules,
    private readonly rows: ScheduleRows,
    private readonly scene: () => Scene,
    private readonly thoughts: SecondThoughts,
  ) {}

  check(): void {
    const rows = this.rows.all();
    const { simulation } = this.state;
    if (this.#versions.at(-1)?.rows !== rows) this.#versions.push({ rows, at: simulation.now });
    for (const { name } of rows) this.#offer(name, name);
    for (const { name, wakeId } of this.schedules.attempts) this.#offer(wakeId, name);
    for (const plan of this.#plans) if (this.#follow(plan)) this.#plans.delete(plan);
  }

  /** Once for the schedule itself, and once for each of its runs. */
  #offer(key: string, schedule: string): void {
    if (this.#offered.has(key)) return;
    this.#offered.add(key);
    const { simulation } = this.state;
    if (simulation.faultsStopped) return;
    const about = simulation.uniqueId(`about(${schedule})`);
    this.thoughts.offer(about, this.schedules.schedules.get(schedule)!.message);
    const act = String(simulation.choose(`page:${about}`, ACTS));
    if (act === "nothing") return;
    simulation.schedule({
      id: `a user thinks of ${about}`,
      at: simulation.now + Number(simulation.choose(`quit:page(${about})`, DELAYS)),
      owner: undefined,
      run: () => void this.#plans.add({ schedule, act }),
    });
  }

  #follow({ schedule, act }: Plan): boolean {
    if (this.state.simulation.faultsStopped) return true;
    const id = this.schedules.schedules.get(schedule)?.id;
    if (id === undefined) return true;
    const scene = this.scene();
    const session = scene.live.find(
      (one) => one.client?.connectionState === "online" && !scene.isFrozen(one),
    );
    if (!session) return false;
    scene.act(session, `${act} ${schedule} on its page`, () => this.#act(session, id, act));
    return true;
  }

  async #act(session: ClientSession, scheduleId: string, act: string): Promise<unknown> {
    const calls = session.client?.rpc?.schedules;
    if (!calls) return "not connected";
    switch (act) {
      case "pause":
      case "resume":
        return void (await calls.update({ scheduleId, enabled: act === "resume" }));
      case "run":
        return void (await calls.run({ scheduleId }));
      case "delete":
        return void (await calls.delete({ scheduleId }));
      default: {
        const askedAt = this.state.simulation.now;
        this.#requireTrue((await calls.list({})).items, askedAt);
        return undefined;
      }
    }
  }

  #visible({ session, platform }: ScheduleRow): boolean {
    return platform !== "native" || !this.state.history.thread(threadIn(session)).deleted;
  }

  /** The list is what Core had stored at some moment between the question and the answer. */
  #requireTrue(items: readonly ScheduleSummary[], askedAt: number): void {
    const shown = items
      .filter(({ thread }) => !thread || !this.state.history.threads.get(thread.id)?.deleted)
      .map(({ id, title, state, nextRunAt, starting = false }) =>
        JSON.stringify([id, title, state, nextRunAt, starting]),
      )
      .sort()
      .join("\n");
    const before = this.#versions.findLastIndex(({ at }) => at < askedAt);
    const candidates = this.#versions
      .slice(Math.max(before, 0))
      .map(({ rows }) => rows)
      .concat([this.rows.all()]);
    const isTrue = candidates.some(
      (rows) =>
        rows
          .filter((row) => this.#visible(row))
          .map(summaryOf)
          .sort()
          .join("\n") === shown,
    );
    if (isTrue) return;
    this.state.simulation.violation({
      invariant: "page-lists-the-stored-schedules",
      operation: "list",
      detail: `A page shows ${shown || "no schedule"}, which Core has not stored`,
    });
  }
}
