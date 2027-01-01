import type { Domain } from "../../engine/decisions";
import type { SimulatedProcess } from "../../engine/process";
import type { ChatAnswer } from "../../models/chat";
import type { CoreState } from "./state";
import { GAPS, type Users } from "./users";

const HEADING = "## simulated\n";
/**
 * What a user does when a card begins to offer to pause its run, and when it begins to offer to resume it. A cancel
 * ends the run, so it comes less often.
 */
const WHILE_ACTIVE: Domain = [
  "nothing",
  "Pause",
  "Pause twice",
  "Pause",
  "Pause and Cancel",
  "Cancel",
];
const WHILE_PAUSED: Domain = [
  "Resume",
  "Resume twice",
  "Resume twice",
  "Resume and Cancel",
  "Cancel",
];
/** Longer than Discord remembers that it has already posted a message which Core sends again. */
const AWAY: Domain = [0, 11 * 60_000];
/** A user who sees that nothing has happened tries again. */
const AGAIN_MS = 20_000;
const TRIES = 6;

/** One press of a button on a card. */
export type Press = {
  readonly kind: string;
  /** What the button sends. It is good for one press. */
  readonly token: string;
  readonly at: number;
  /** The name of the interaction. */
  readonly id: string;
  readonly card: string;
};

/** The people who control the workflow run of a case over its card. They see only what the chat shows. */
export class CardUsers {
  readonly presses: Press[] = [];
  readonly #posted = new Set<string>();
  #isRecorded = false;
  /** What the cards offered when somebody last looked. */
  #offered = "";
  #looks = 0;
  #isHurried = false;

  constructor(
    private readonly state: CoreState,
    private readonly users: Users,
  ) {}

  get cards(): readonly ChatAnswer[] {
    return this.state.chat.answers.filter(({ text }) => text.startsWith(HEADING));
  }

  /** The host of Core can go away while Core posts a card: before Discord has it, and before Core hears of it. */
  disturb(core: SimulatedProcess): void {
    this.#disturbPost(core);
    this.#disturbAnswer(core);
  }

  /** Whether Discord still gets the card depends on what becomes of the request of a Core that has ended. */
  #disturbPost(core: SimulatedProcess): void {
    const { live, simulation, workflows } = this.state;
    if (this.#isRecorded || !live?.generation.alive) return;
    const [record] = workflows.read("SELECT 1 FROM workflow_surface_bindings");
    if (!record) return;
    this.#isRecorded = true;
    if (this.cards.length > 0) return;
    const away = Number(simulation.choose("unposted:card", AWAY));
    if (away === 0) return;
    simulation.note("the host of Core goes away while Core posts the card");
    core.restart(away);
  }

  #disturbAnswer(core: SimulatedProcess): void {
    const { chat, simulation } = this.state;
    const card = this.cards.find(({ id }) => !this.#posted.has(id));
    if (!card) return;
    this.#posted.add(card.id);
    if (chat.server.get(card.id)!.isKnown) return;
    const away = Number(simulation.choose(`away:card(${card.id})`, AWAY));
    if (away === 0) return;
    simulation.note(`the host of Core goes away before Core hears of ${card.id}`);
    core.restart(away);
  }

  /** From now on nobody leaves a run paused. */
  hurry(): void {
    this.#isHurried = true;
    this.#offered = "";
  }

  /** Looks whether a card offers something new. */
  look(): void {
    const offered = this.cards.flatMap(({ offers }) => offers.map(({ label }) => label)).join(" ");
    if (offered === this.#offered) return;
    this.#offered = offered;
    if (offered === "") return;
    this.#looks += 1;
    const isPaused = offered.includes("Resume");
    const { simulation } = this.state;
    // Core asks its user to end a run that it cannot go on with.
    if (offered === "Cancel") {
      this.#later("ends the run", 0, () => this.#press(["Cancel"]));
      return;
    }
    if (this.#isHurried) {
      if (isPaused) this.#later("resumes the run", 0, () => this.#press(["Resume"]));
      return;
    }
    this.#pressOld(offered);
    const domain = isPaused ? WHILE_PAUSED : WHILE_ACTIVE;
    const act = String(simulation.choose(`presses:${this.#looks}`, domain));
    if (act === "nothing") return;
    const gap = Number(simulation.choose(`gap:presses(${this.#looks})`, GAPS));
    const [first = "", second] = act.split(/ and | /u);
    const labels = second === undefined ? [first] : [first, second === "twice" ? first : second];
    this.#later(`presses ${act}`, gap, () => this.#press(labels));
  }

  /** An app that has not heard of the last changes can still show a button that has gone. */
  #pressOld(offered: string): void {
    const last = this.presses.findLast(({ kind }) => offered.includes(kind));
    const key = `old:presses(${this.#looks})`;
    if (!last || this.state.simulation.choose(key, ["gone", "shown"]) === "gone") return;
    this.#later(`presses the old ${last.kind}`, 100, () => this.#send(last));
  }

  #later(name: string, delay: number, act: () => void): void {
    this.users.act(this.state.simulation.uniqueId(name), delay, act);
  }

  #send({ kind, token, card }: Pick<Press, "kind" | "token" | "card">): void {
    const { chat, simulation } = this.state;
    const id = chat.press(card, token);
    this.presses.push({ kind, token, card, id, at: simulation.now });
    simulation.note(`user presses ${kind} on ${card}`);
  }

  /** Presses what a card offers at this moment, and again when it has offered nothing else since then. */
  #press(labels: readonly string[], tries = TRIES): void {
    const cards = this.cards.filter(({ offers }) =>
      offers.some(({ label }) => label === labels[0]),
    );
    // A user who sees several cards tries them all.
    const card = cards.at(-1 - (tries % Math.max(1, cards.length)));
    const pressed = labels.flatMap((kind) => {
      const button = card?.offers.find(({ label }) => label === kind);
      if (!card || !button) return [];
      this.#send({ kind, token: button.press, card: card.id });
      return [kind];
    });
    if (pressed.length === 0 || tries === 1) return;
    const looks = this.#looks;
    // A user does not give up before Core is back.
    const { now, disturbedUntil } = this.state.simulation;
    const left = now < disturbedUntil ? tries : tries - 1;
    this.#later("looks at the card", AGAIN_MS, () => {
      if (this.#looks === looks) this.#press(labels, left);
    });
  }
}
