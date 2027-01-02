import path from "node:path";
import type { NativeSecretRequest } from "@stanley2058/lilac-client-protocol";
import type { Generation } from "../../engine/simulation";
import { StoredRows } from "../../models/sqlite-rows";
import { DATABASES } from "../../native-production";
import type { Check } from "../core/state";
import type { Attempt, SecretValues } from "./secret-values";
import type { NativeState } from "./state";

/** `QUESTION_INACTIVITY_TIMEOUT_MS` in question-service.ts */
export const EXPIRES_MS = 10 * 60_000;
/** Core tries again after 5 s when its database was busy. */
const ENDS_WITHIN_MS = 30_000;

type CardState = NativeSecretRequest["view"]["state"];
export type Card = {
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly label: string;
  readonly requestId: string;
  readonly respondentId: string;
  readonly fields: readonly { readonly name: string; readonly secret: boolean }[];
  /** The life of Core that has asked. */
  readonly generation: Generation | undefined;
  readonly seenAt: number;
  /** Whether the card is still in a conversation. */
  isThere: boolean;
  state: CardState;
};

/** The cards of the conversations, and what becomes of them. */
export class SecretCards implements Check {
  readonly #rows: StoredRows;
  /** By ID. */
  readonly all = new Map<string, Card>();
  /** By card, since when nothing waits for its answer any more. */
  readonly #abandonedAt = new Map<string, number>();
  #isAsked = false;

  constructor(
    private readonly state: NativeState,
    private readonly values: SecretValues,
  ) {
    const file = path.join(state.directory, DATABASES.native);
    this.#rows = new StoredRows(state.simulation, file, "native_records");
  }

  /** The agent has asked for the first time. */
  expect(): void {
    this.#isAsked = true;
  }

  get pending(): readonly Card[] {
    return [...this.all.values()].filter(({ state, isThere }) => isThere && state === "pending");
  }

  labelled(label: string): readonly Card[] {
    return [...this.all.values()].filter((card) => card.label === label);
  }

  #violation(invariant: string, operation: string, detail: string): never {
    return this.state.simulation.violation({ invariant, operation, detail });
  }

  #read(): void {
    const { simulation, history } = this.state;
    const rows = this.#rows.read<{ threadId: string; turnId: string; card: string }>(
      `SELECT turn.thread_id AS threadId, turn.id AS turnId, json_extract(part.value, '$.data') AS card
       FROM native_records AS turn,
         json_each(json_extract(turn.data_json, '$.value.messages')) AS message,
         json_each(json_extract(message.value, '$.parts')) AS part
       WHERE turn.kind = 'turn' AND json_extract(part.value, '$.type') = 'data-secret-request'
       ORDER BY turn.position`,
    );
    for (const card of this.all.values()) card.isThere = false;
    for (const { threadId, turnId, card } of rows) {
      const {
        secretRequestId: id,
        label,
        requestId,
        respondentId,
        view,
      } = JSON.parse(card) as NativeSecretRequest;
      const known = this.all.get(id) ?? {
        id,
        threadId,
        turnId,
        label,
        requestId,
        respondentId,
        fields: view.state === "pending" ? view.fields : [],
        generation: this.state.core,
        seenAt: simulation.now,
        isThere: true,
        state: view.state,
      };
      this.all.set(id, known);
      known.isThere = !history.thread(threadId).deleted;
      if (known.state === view.state) continue;
      if (known.state !== "pending")
        this.#violation(
          "a-card-ends-once",
          `${known.state} to ${view.state}`,
          `The card of ${label} was ${known.state} and is ${view.state} now`,
        );
      known.state = view.state;
      simulation.note(`the card of ${label} is ${view.state}`);
    }
  }

  check(): void {
    if (!this.#isAsked) return;
    this.#read();
    for (const card of this.pending) this.#requireEnd(card);
  }

  /** A life that stands still, or that a fault holds up, gets its time again. */
  #isOver(since: number, withinMs: number): boolean {
    const { simulation, live } = this.state;
    if (!live?.generation.alive || live.generation.pausedUntil > simulation.now) return false;
    const from = Math.max(since, simulation.disturbedUntil, live.generation.startedAt);
    return simulation.now - from > withinMs;
  }

  /** Why nothing waits for the answer, if nothing does. */
  #reasonFor({ generation, requestId }: Card): string | undefined {
    if (generation?.alive === false) return "restart";
    const owner = this.state.ownerOf(requestId);
    return owner?.outcome ? `run ${owner.outcome.kind}` : undefined;
  }

  #requireEnd(card: Card): void {
    const { simulation } = this.state;
    if (this.#isOver(card.seenAt + EXPIRES_MS, ENDS_WITHIN_MS))
      this.#violation(
        "a-card-expires-in-time",
        "pending",
        `The card of ${card.label} is open for ${simulation.now - card.seenAt} ms`,
      );
    const reason = this.#reasonFor(card);
    if (!reason) return;
    const since = this.#abandonedAt.get(card.id) ?? simulation.now;
    this.#abandonedAt.set(card.id, since);
    if (!this.#isOver(since, ENDS_WITHIN_MS)) return;
    this.#violation(
      "a-card-ends-with-its-request",
      reason,
      `The card of ${card.label} is open, and nothing has waited for it since ${since}`,
    );
  }

  /** The cards that Core still has to close. */
  unfinished(): readonly string[] {
    return this.pending
      .filter((card) => this.#reasonFor(card))
      .map(({ label }) => `The card of ${label} is open`);
  }

  /** Core has taken this answer. */
  requireRightful({ card: id, by, kind, isPartial }: Attempt): void {
    const card = this.all.get(id)!;
    if (by !== card.respondentId)
      this.#violation(
        "only-the-asked-user-answers",
        kind,
        `${by} has answered the card of ${card.label}, which is for ${card.respondentId}`,
      );
    if (isPartial)
      this.#violation(
        "a-partial-answer-is-refused",
        kind,
        `Core has taken an answer to ${card.label} without a value for each field`,
      );
  }

  /** What Core has said to the users who have answered. */
  requireFairAnswers(): void {
    for (const attempt of this.values.attempts) {
      if (attempt.reply !== "accepted") continue;
      const card = this.all.get(attempt.card)!;
      this.requireRightful(attempt);
      const expected = attempt.kind === "save" ? "saved" : "declined";
      if (card.isThere && card.state !== expected)
        this.#violation(
          "an-accepted-answer-is-kept",
          attempt.kind,
          `The card of ${card.label} is ${card.state}, and its user was told that it is ${expected}`,
        );
      const others = this.values.attemptsFor(card.id);
      if (others.some((other) => other !== attempt && other.reply === "accepted"))
        this.#violation(
          "a-card-takes-one-answer",
          attempt.kind,
          `Core has taken two answers to the card of ${card.label}`,
        );
    }
  }

  close(): void {
    this.#rows.close();
  }
}
