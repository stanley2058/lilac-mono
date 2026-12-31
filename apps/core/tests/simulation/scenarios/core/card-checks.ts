import type { Generation } from "../../engine/simulation";
import type { CardUsers, Press } from "./card-users";
import { Deadlines } from "./deadline";
import { isLostCard, isOutdatedCard, isOverlookedCard, isRefusedPress } from "./known-faults";
import type { Check, CoreState } from "./state";
import { CANCELLED_BY_USER, needsAttention } from "./workflow-checks";

/** As in discord-adapter.ts, once the event of a press is stored. */
const RECEIVED = "Workflow action received.";
/** What the first line of a card says about a run that has ended or that waits for its user. */
const SAYS: Readonly<Record<string, string>> = {
  succeeded: "**Succeeded**",
  failed: "**Failed**",
  cancelled: "**Cancelled**",
  paused: "**Paused**",
};
/** An event whose handling a fault has interrupted comes again when its lease has run out. */
const LEASE_MS = 60_000;
const ENDS: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"]);

type RunRow = { readonly state: string; readonly detail: string | null };
type BindingRow = { readonly nextAttemptAt: number | null };
/** A change of the run, and which button asks for it. */
type Change = { readonly by: string | undefined; readonly to: string; readonly at: number };

function offersIn({ state, detail }: RunRow): string {
  if (ENDS.has(state)) return "";
  if (needsAttention(detail)) return "Cancel";
  return state === "paused" ? "Resume Cancel" : "Pause Cancel";
}

function headingIn({ state, detail }: RunRow): string {
  return needsAttention(detail) && !ENDS.has(state) ? "**Needs attention**" : (SAYS[state] ?? "");
}

function buttonFor(from: string, { state, detail }: RunRow): string | undefined {
  if (state === "paused") return needsAttention(detail) ? undefined : "Pause";
  if (state === "cancelled" && detail === CANCELLED_BY_USER) return "Cancel";
  return from === "paused" && !ENDS.has(state) ? "Resume" : undefined;
}

export type CardCheck = Check & { unfinished(): readonly string[] };

/** The card of a run shows what the run does, and its buttons do what they say, once. */
export function cardChecks(state: CoreState, users: CardUsers): CardCheck {
  const { simulation, model, chat } = state;
  const deadlines = new Deadlines(simulation);
  const changes: Change[] = [];
  let known: string | undefined;
  /** When the projector has last meant to try again. */
  let triesAt = 0;
  /** The life of Core in which the run came to its present state. */
  let endedIn: Generation | undefined;

  const violation = (invariant: string, operation: string, detail: string): never =>
    simulation.violation({ invariant, operation, detail });

  const read = <T>(sql: string): T | undefined => state.workflows.read<T>(sql)[0];

  /** A button works for one press, however often it is pressed. */
  const requirePress = (change: Change): void => {
    const { by } = change;
    if (by === undefined) return;
    const tokens = new Set(users.presses.filter(({ kind }) => kind === by).map((p) => p.token));
    const times = changes.filter((other) => other.by === by).length;
    if (times <= tokens.size) return;
    violation(
      "press-acts-once",
      by,
      `The run is ${change.to} for the ${times}. time by ${by}, of which users have pressed ${tokens.size}`,
    );
  };

  const follow = (row: RunRow): void => {
    if (row.state === known) return;
    const change = { by: buttonFor(known ?? "", row), to: row.state, at: simulation.now };
    known = row.state;
    endedIn = state.live?.generation;
    changes.push(change);
    simulation.note(`run is ${row.state}${change.by ? ` by ${change.by}` : ""}`);
    requirePress(change);
  };

  /**
   * Whether the run has done what the button says since somebody first pressed it, or has ended. What it did after the
   * press of a newer button of the kind is no answer to this one.
   */
  const hasActed = ({ kind, token }: Press): boolean => {
    const { presses } = users;
    const first = presses.findIndex((press) => press.token === token);
    const { at } = presses[first]!;
    const known = new Set(presses.slice(0, first + 1).map((press) => press.token));
    const newer = presses
      .slice(first)
      .find((press) => press.kind === kind && !known.has(press.token));
    const until = newer?.at ?? Number.POSITIVE_INFINITY;
    return changes.some(
      ({ by, to, at: then }) => ENDS.has(to) || (by === kind && then >= at && then < until),
    );
  };

  const requireActs = (): void => {
    for (const press of users.presses) {
      const { notice } = chat.server.interactions.get(press.id);
      if (notice !== RECEIVED) continue;
      const isRight =
        hasActed(press) || isLostCard(state, press.card) || isRefusedPress(state, press.token);
      deadlines.require(
        press.id,
        isRight,
        () =>
          violation(
            "press-acts",
            press.kind,
            `Core has told the user that it received ${press.id}, but the run is ${known} and not changed by ${press.kind}`,
          ),
        simulation.disturbedUntil < press.at ? press.at : simulation.disturbedUntil + LEASE_MS,
      );
    }
  };

  const requireCard = (row: RunRow): void => {
    const { state: run } = row;
    const binding = read<BindingRow>(
      `SELECT next_attempt_at AS nextAttemptAt FROM workflow_surface_bindings`,
    );
    const nextAttemptIn = (binding?.nextAttemptAt ?? 0) - simulation.wallNow;
    if (nextAttemptIn > 0) triesAt = simulation.now + nextAttemptIn;
    const notBefore = Math.max(triesAt, changes.at(-1)!.at);
    // The projector waits longer after each try, up to some minutes.
    if (nextAttemptIn > 0) model.busyUntil = Math.max(model.busyUntil, simulation.now);
    const isOverlooked = endedIn !== state.live?.generation && isOverlookedCard(state);
    const cards = users.cards.filter(({ id }) => !isLostCard(state, id));
    deadlines.require(
      "card",
      cards.length > 0 || isOverlooked,
      () => violation("run-has-one-card", "none", `The run is ${run}, but the chat has no card`),
      notBefore,
    );
    if (cards.length > 1)
      violation(
        "run-has-one-card",
        "several",
        `The run has ${cards.map(({ id }) => id).join(" ")}`,
      );
    for (const { id, text, offers } of users.cards) {
      const offered = offers.map(({ label }) => label).join(" ");
      const isTrue = offered === offersIn(row) && text.includes(headingIn(row));
      const isRight = isTrue || isOverlooked || isLostCard(state, id) || isOutdatedCard(state, id);
      deadlines.require(
        id,
        isRight,
        () =>
          violation(
            "card-shows-its-run",
            run,
            `The run is ${run}, but ${id} offers "${offered}" and says ${text.split("\n")[3]}`,
          ),
        notBefore,
      );
    }
  };

  return {
    check() {
      const row =
        state.live && read<RunRow>(`SELECT state, terminal_detail AS detail FROM workflow_runs`);
      if (!row) return;
      follow(row);
      users.look();
      if (!state.live?.generation.alive) return;
      requireActs();
      requireCard(row);
      // Whatever waits for a user is not stuck.
      if (row.state === "paused") model.busyUntil = Math.max(model.busyUntil, simulation.now);
    },
    unfinished: () => deadlines.open.map((what) => `the chat is not right about ${what}`),
  };
}
