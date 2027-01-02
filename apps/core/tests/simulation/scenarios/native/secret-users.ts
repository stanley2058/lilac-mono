import type { Domain } from "../../engine/decisions";
import { running } from "../../engine/globals";
import { SimulatedProcess } from "../../engine/process";
import { accessTokenOf } from "../../models/identity-provider";
import { bootIndependent, ClientSession } from "../../models/native-client";
import { GUEST } from "../../native-production";
import type { Check } from "../core/state";
import type { Users } from "./extras";
import type { Card, SecretCards } from "./secret-cards";
import type { Attempt, SecretValues } from "./secret-values";
import type { NativeState } from "./state";

const ACTS: Domain = [
  "saves",
  "declines",
  "leaves a field empty",
  "saves in two tabs",
  "waits",
  "rewinds",
];
/** The last ones are right before and right after the card expires. */
const DELAYS: Domain = [1_000, 0, 20_000, 599_950, 600_000, 601_000];
/** Another member of the conversation, who was not asked. */
const GUEST_ACTS: Domain = ["looks on", "saves", "declines"];
const TRIES_AGAIN_MS = 3_000;
const MOST_TRIES = 10;
/** The codes of `nativeErrorCode` in rpc.ts that a user can act on. Any other error says nothing of the answer. */
const REFUSALS = new Set(["FORBIDDEN", "NOT_FOUND", "CONFLICT", "INVALID_INPUT"]);

/** The users whom the agent asks for a secret. */
export class SecretUsers implements Check {
  readonly #seen = new Set<string>();
  /** The cards that users leave for later. */
  readonly #later: Card[] = [];
  readonly #guest: SimulatedProcess;
  #guestSession: ClientSession | undefined;
  #isGuestThere = false;
  #isHurried = false;

  constructor(
    private readonly state: NativeState,
    private readonly cards: SecretCards,
    private readonly values: SecretValues,
    private readonly users: Users,
  ) {
    this.#guest = new SimulatedProcess(state.simulation, GUEST, (generation) =>
      running.run(generation, () => {
        const { native, web, simulation } = users.scene();
        const session = new ClientSession(
          generation,
          GUEST,
          { threadId: undefined },
          native,
          GUEST,
        );
        const headers = { authorization: `Bearer ${accessTokenOf(GUEST)}` };
        this.#guestSession = session;
        bootIndependent({ native, web, simulation }, session, {
          caches: false,
          credentials: { headers, take() {} },
        });
      }),
    );
  }

  /** After the faults, a card holds up nobody any more. */
  hurry(): void {
    this.#isHurried = true;
    for (const card of this.#later.splice(0)) this.#act(card, "saves", 0);
  }

  check(): void {
    for (const card of this.cards.pending) {
      if (this.#seen.has(card.id)) continue;
      this.#seen.add(card.id);
      this.#decide(card);
    }
    this.cards.requireFairAnswers();
  }

  #decide(card: Card): void {
    const { simulation } = this.state;
    const name = simulation.uniqueId(card.label.replace("Secret of ", ""));
    const act = String(simulation.choose(`secret:${name}`, ACTS));
    const delay = Number(simulation.choose(`secret-wait:${name}`, DELAYS));
    const visit = simulation.choose(`secret-guest:${name}`, GUEST_ACTS);
    if (visit !== "looks on") this.#visit(card, visit === "saves" ? "save" : "decline");
    if (act === "waits" && !this.#isHurried) this.#later.push(card);
    else this.#act(card, act === "waits" ? "saves" : act, delay);
  }

  /** The guest answers before the user who was asked does. */
  #visit(card: Card, kind: Attempt["kind"], tries = 1): void {
    if (!this.#isGuestThere) this.#guest.startAfter(0);
    this.#isGuestThere = true;
    this.#schedule(`${GUEST} answers ${card.label}`, tries === 1 ? 100 : TRIES_AGAIN_MS, () => {
      const session = this.#guestSession;
      const isOnline = session?.client?.connectionState === "online";
      if (session && isOnline) return this.#answer(session, card, kind, false);
      if (tries < MOST_TRIES) this.#visit(card, kind, tries + 1);
    });
  }

  #schedule(what: string, delay: number, run: () => void): void {
    const { simulation } = this.state;
    const at = simulation.now + delay;
    simulation.schedule({ id: simulation.uniqueId(what), at, owner: undefined, run });
  }

  #act(card: Card, act: string, delay: number, tries = 1): void {
    this.#schedule(`somebody ${act} for ${card.label}`, delay, () => {
      const scene = this.users.scene();
      const ready = scene.live.filter(
        (one) => one.client?.connectionState === "online" && !scene.isFrozen(one),
      );
      const [session, other = session] = ready;
      if (!session) return this.#again(card, act, tries);
      if (act === "rewinds") return this.#rewind(session, card);
      const kind = act === "declines" ? "decline" : "save";
      const isPartial = act === "leaves a field empty";
      this.#answer(session, card, kind, isPartial, (reply) => {
        if (reply === undefined) return this.#again(card, act, tries);
        // The page tells what is missing, and the card stays open.
        if (isPartial) this.#act(card, "saves", 1_000);
      });
      if (act === "saves in two tabs") this.#answer(other!, card, kind, false);
    });
  }

  #again(card: Card, act: string, tries: number): void {
    if (tries < MOST_TRIES) this.#act(card, act, TRIES_AGAIN_MS, tries + 1);
  }

  #answer(
    session: ClientSession,
    card: Card,
    kind: Attempt["kind"],
    isPartial: boolean,
    heard: (reply: Attempt["reply"]) => void = () => {},
  ): void {
    const fields = isPartial ? card.fields.slice(1) : card.fields;
    const values = Object.fromEntries(
      kind === "save" ? fields.map(({ name, secret }) => [name, this.values.make(secret)]) : [],
    );
    const { simulation } = this.state;
    const attempt: Attempt = {
      card: card.id,
      by: session.user,
      kind,
      values,
      isPartial,
      at: simulation.now,
      wallAt: simulation.wallOf("core"),
      reply: undefined,
    };
    this.values.attempts.push(attempt);
    const what = `${kind}s ${card.label}${isPartial ? " in part" : ""}`;
    const target = { threadId: card.threadId, messageId: card.id };
    this.users.scene().act(session, what, async () => {
      const answer = kind === "save" ? { kind, values } : { kind };
      const told = await session.client?.rpc?.secrets.answer({ ...target, answer }).then(
        () => "accepted",
        (error: unknown) => {
          const code = String(Reflect.get(Object(error), "code"));
          return REFUSALS.has(code) ? `refused: ${code}` : undefined;
        },
      );
      attempt.reply = told?.startsWith("refused") ? "refused" : (told as "accepted" | undefined);
      heard(attempt.reply);
      return told ?? "no reply";
    });
  }

  /** A page that has not heard of the run yet offers it, and so does one of another device. */
  #rewind(session: ClientSession, { threadId, turnId, label }: Card): void {
    const scene = this.users.scene();
    const turn = scene.history.latest(threadId).turns.find(({ id }) => id === turnId);
    const { deleted } = scene.history.thread(threadId);
    const { rpc } = session.client!;
    if (!turn || deleted || !rpc) return;
    scene.act(session, `takes back what has led to ${label}`, async () => {
      const { checkpoint } = await rpc.threads.sync({ threadId });
      const { historyGeneration, projectionRevision: expectedRevision } = checkpoint;
      const commandId = session.generation.uuid();
      const target = { threadId, commandId, turnId, historyGeneration, expectedRevision };
      return scene.record.interrupts({ kind: "rewind", threadId, from: turn.position }, () =>
        rpc.threads.rewind(target),
      );
    });
  }
}
