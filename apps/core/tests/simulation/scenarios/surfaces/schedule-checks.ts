import { ScheduleRows, type ScheduleRow } from "../../models/schedule-rows";
import { OWNER } from "../../native-production";
import type { Check } from "../core/state";
import type { Accounts } from "./accounts";
import type { Look, SurfacesAgent } from "./agent";
import type { ChatState } from "./traffic";

type Listed = {
  readonly schedules: readonly { readonly id: string }[];
  /** Says that schedules can be missing. */
  readonly incomplete?: string;
};

/**
 * The heartbeat acts for the owner. So it sees the schedules that the owner has made on either surface, as far as the
 * accounts of Discord are theirs, and none of anybody else.
 */
export class ScheduleChecks implements Check {
  readonly #rows: ScheduleRows;
  readonly #stored = new Map<string, { readonly row: ScheduleRow; readonly at: number }>();
  readonly #judged = new Set<string>();
  #prompts = 0;

  constructor(
    private readonly chat: ChatState,
    private readonly agent: SurfacesAgent,
    private readonly accounts: Accounts,
  ) {
    this.#rows = new ScheduleRows(chat.simulation, chat.directory);
  }

  check(): void {
    const { simulation } = this.chat;
    for (const row of this.#rows.all())
      if (!this.#stored.has(row.id)) this.#stored.set(row.id, { row, at: simulation.now });
    for (const { calls } of this.agent.prompts.slice(this.#prompts)) {
      this.#prompts += 1;
      for (const { id, output, isInterrupted, isError } of calls) {
        const look = this.agent.looks.find((other) => other.id === id);
        if (!look || !output || isInterrupted || isError || this.#judged.has(id)) continue;
        this.#judged.add(id);
        this.#judge(look, (JSON.parse(output) as { readonly value: Listed }).value);
      }
    }
  }

  #judge(look: Look, listed: Listed): void {
    const shown = new Set(listed.schedules.map(({ id }) => id));
    const states = this.accounts.between(OWNER, look.at, this.chat.simulation.now);
    // A provider that fails leaves it with the schedules of the web, and it has to say so.
    const isTold = listed.incomplete !== undefined;
    for (const { row, at } of this.#stored.values()) {
      const { platform, user } = row;
      if (platform === "heartbeat") continue;
      const isOwn = (accounts: readonly string[]): boolean =>
        platform === "native"
          ? user === OWNER
          : accounts.includes(this.chat.chat.named(user ?? "nobody"));
      if (shown.has(row.id) && !states.some(isOwn))
        this.#complain("foreign", `${look.id} shows ${row.name} of ${user} on ${platform}`);
      if (shown.has(row.id) || at >= look.at || !states.every(isOwn)) continue;
      if (platform === "discord" && isTold && this.accounts.hasFailedSince(OWNER, look.at))
        continue;
      this.#complain("missing", `${look.id} does not show ${row.name} of ${platform}`);
    }
  }

  #complain(operation: string, detail: string): never {
    return this.chat.simulation.violation({
      invariant: "heartbeat-sees-what-its-owner-planned",
      operation,
      detail,
    });
  }

  close(): void {
    this.#rows.close();
  }
}
