import type { Simulation } from "../../engine/simulation";
import {
  contentOf,
  isUnfinished,
  type AuthoritativeHistory,
  type HistoryTurn,
  type Receipt,
  type StoredInput,
} from "../../models/native-history";
import type { AnswerSource } from "../../models/native-ledger";
import { isLeftActive, KNOWN_FAULTS } from "./known-faults";
import type { Interruption, Sent, UserRecord } from "./record";
import type { Sharing } from "./sharing";

const ANSWER_STATES: Readonly<Record<string, string>> = {
  completed: "complete",
  failed: "failed",
  cancelled: "canceled",
};

const ENDED: ReadonlySet<string> = new Set(Object.values(ANSWER_STATES));

function hasChangedMode({ triedAs }: Sent): boolean {
  return triedAs.size > 1 && KNOWN_FAULTS.has("resend-in-another-mode-is-refused");
}

/**
 * Follows every message from the client to its end: it is stored once if the client says so, it has one place
 * in the history, and it ends once, with an answer or with something that a user did.
 */
export class MessageFate {
  readonly #firstSeen = new Map<string, number>();
  readonly #steered = new Set<string>();
  readonly #compared = new Set<HistoryTurn>();
  readonly #canceled = new Set<string>();
  readonly #deleted = new Set<string>();
  #discardings = 0;

  constructor(
    private readonly simulation: Simulation,
    private readonly history: AuthoritativeHistory,
    private readonly record: UserRecord,
    private readonly answers: AnswerSource,
    /** Whether the request of a message could not be stored, the last time that production tried. */
    private readonly wasRefused: (deliveryId: string) => boolean,
    private readonly sharing: Sharing | undefined,
  ) {}

  /** After each change of the database. */
  check(): void {
    const { history, simulation } = this;
    const stored = new Map<string, StoredInput[]>();
    for (const input of history.inputs) {
      const sent = this.record.sent.get(input.commandId);
      if (!sent) continue;
      stored.set(input.commandId, [...(stored.get(input.commandId) ?? []), input]);
      if (!this.#firstSeen.has(input.id)) this.#firstSeen.set(input.id, simulation.now);
      if (input.mode === "steer") this.#steered.add(input.id);
      this.#checkPlace(sent, input);
      this.#checkCancellation(sent, input);
    }
    for (const [commandId, inputs] of stored) {
      if (inputs.length === 1) continue;
      this.#violation(
        "a-message-is-stored-once",
        this.record.sent.get(commandId)!,
        `is stored ${inputs.length} times`,
      );
    }
    for (const sent of this.record.sent.values()) {
      if (sent.outcomes.at(-1) === "accepted" && !stored.has(sent.commandId))
        this.#violation("an-accepted-message-is-stored", sent, "is not in the database");
      const isRefused = sent.outcomes.length === 1 && sent.outcomes[0] === "rejected";
      const [input] = stored.get(sent.commandId) ?? [];
      if (input && isRefused && !sent.isTrying && !this.#canBeMistaken(sent, input))
        this.#violation("a-refused-message-is-not-stored", sent, "is in the database");
    }
    this.#checkDeletions();
    this.#checkOrder();
    this.#checkAnswers();
    this.#checkDiscardings();
  }

  /** At the end, when nothing runs any more. */
  checkEnds(): void {
    const { history, record } = this;
    const inputs = new Map(history.inputs.map((input) => [input.commandId, input]));
    for (const sent of record.sent.values()) {
      const input = inputs.get(sent.commandId);
      if (!input) continue;
      const { outcomes } = sent;
      const { deleted } = history.thread(input.threadId);
      const isMistaken = sent.isMistaken || this.#canBeMistaken(sent, input);
      if (outcomes.at(-1) === "rejected" && !deleted && !isMistaken)
        this.#violation("a-refused-message-is-not-stored", sent, "is in the database");
      if (deleted || this.#isDiscarded(input)) continue;
      this.#checkEnd(sent, input);
    }
  }

  /** Whether an earlier try can have reached Core, and Core then refused the next one. */
  #canBeMistaken(sent: Sent, { threadId }: StoredInput): boolean {
    // The user can have lost the right to write in between.
    return hasChangedMode(sent) || this.sharing?.lostWrite(sent.user, threadId) === true;
  }

  #isDiscarded({ threadId, turnId, historyGeneration }: StoredInput): boolean {
    if (turnId) return this.history.discarded.has(turnId);
    return historyGeneration < this.history.thread(threadId).historyGeneration;
  }

  #checkPlace(sent: Sent, input: StoredInput): void {
    const { history } = this;
    if (history.thread(input.threadId).deleted) return;
    if (input.text !== sent.name)
      this.#violation(
        "a-message-keeps-its-text",
        sent,
        `is stored as ${JSON.stringify(input.text)}`,
      );
    if (input.authorId !== sent.user)
      this.#violation("a-message-has-its-author", sent, `is stored as one of ${input.authorId}`);
    const turns = history
      .latest(input.threadId)
      .turns.filter(({ messages }) => messages.has(input.messageId));
    if (turns.length > 1)
      this.#violation(
        "a-message-has-one-place",
        sent,
        `is in the turns ${turns.map(({ position }) => position).join(" and ")}`,
      );
    const [turn] = turns;
    if (!turn) return;
    const author = turn.authors.get(input.messageId);
    if (author !== sent.user)
      this.#violation("a-message-has-its-author", sent, `is shown as one of ${author}`);
    const { text, files } = contentOf(turn.messages.get(input.messageId)!);
    if (text.endsWith(sent.name) && files.join() === sent.files.join()) return;
    this.#violation(
      "a-message-keeps-its-text",
      sent,
      `is shown as ${JSON.stringify(turn.messages.get(input.messageId))}`,
    );
  }

  /** Only a user cancels a message, and after it was stored. */
  #checkCancellation(sent: Sent, input: StoredInput): void {
    if (input.state !== "canceled" || this.#canceled.has(input.id)) return;
    this.#canceled.add(input.id);
    if (this.history.thread(input.threadId).deleted) return;
    const since = this.#firstSeen.get(input.id)!;
    const cancels = ({ kind, threadId, answeredAt, inputId }: Interruption): boolean => {
      if (threadId !== input.threadId || (answeredAt ?? Number.POSITIVE_INFINITY) < since)
        return false;
      return kind === "removal" ? inputId === input.id : true;
    };
    if (this.record.interruptions.some(cancels) || this.sharing?.isOrphaned(input)) return;
    if (this.answers.isCanceledByFault?.(input.deliveryId)) return;
    const missedItsRun = this.#steered.has(input.id) && input.mode === "followup";
    if (missedItsRun && KNOWN_FAULTS.has("second-missed-steer-is-canceled")) return;
    this.#violation("only-a-user-cancels-a-message", sent, "is canceled, but nobody asked for it");
  }

  /** A conversation goes when a user deletes it, or when nothing happened in it for as long as it is kept. */
  #checkDeletions(): void {
    const { history, record, simulation } = this;
    for (const { id, deleted } of history.threads.values()) {
      if (!deleted || this.#deleted.has(id)) continue;
      this.#deleted.add(id);
      const asked = record.interruptions.some(
        ({ kind, threadId }) => kind === "deletion" && threadId === id,
      );
      if (asked) continue;
      const restedAt = history.changedBefore(id);
      if (record.retentionMs !== undefined && simulation.wallNow - restedAt >= record.retentionMs)
        continue;
      simulation.violation({
        invariant: "only-a-user-deletes-a-conversation",
        operation: "maintenance",
        detail: `conversation ${history.order.indexOf(id) + 1} is deleted, but nobody asked for it`,
      });
    }
  }

  /** What opened a turn of its own has the same order in the history as in the queue. */
  #checkOrder(): void {
    const started = new Map(this.answers.started.map((requestId, index) => [requestId, index]));
    const previous = new Map<string, { sent: Sent; turn: HistoryTurn; start: number }>();
    const inputs = [...this.history.inputs].sort((a, b) => a.position - b.position);
    for (const input of inputs) {
      const sent = this.record.sent.get(input.commandId);
      if (!sent || this.#steered.has(input.id) || !input.turnId) continue;
      const turn = this.history.latest(input.threadId).turns.find(({ id }) => id === input.turnId);
      if (!turn) continue;
      const before = previous.get(input.threadId);
      const start = started.get(input.requestId) ?? Number.POSITIVE_INFINITY;
      if (before && (before.turn.position >= turn.position || before.start > start))
        this.#violation(
          "messages-keep-their-order",
          sent,
          `is answered before ${before.sent.name}`,
        );
      const neverRan = !started.has(input.requestId) && !isUnfinished(input);
      previous.set(input.threadId, { sent, turn, start: neverRan ? -1 : start });
    }
  }

  /** The stored answer is what the agent wrote, no less and no more. */
  #checkAnswers(): void {
    const { history, record, simulation } = this;
    for (const input of history.inputs) {
      const sent = record.sent.get(input.commandId);
      if (!sent || input.mode === "steer" || !input.turnId) continue;
      const turn = history.latest(input.threadId).turns.find(({ id }) => id === input.turnId);
      if (!turn || !ENDED.has(turn.state) || this.#compared.has(turn)) continue;
      const written = this.answers.written(input.requestId);
      if (!written) continue;
      this.#compared.add(turn);
      const isPrefix = (): boolean =>
        ["", ...written.versions].some((version) => version.startsWith(turn.answer));
      const matches =
        this.answers.agreesWith?.(input.requestId, turn) ??
        (turn.state === "canceled" ? isPrefix() : written.text === turn.answer);
      if (matches) continue;
      if (hasOldOutput(input, history) && KNOWN_FAULTS.has("old-output-stays-in-the-answer"))
        continue;
      simulation.violation({
        invariant: "an-answer-is-stored-as-written",
        operation: `${turn.state} turn`,
        detail: `the answer to ${sent.name} is ${brief(turn.answer)}, but the agent wrote ${brief(written.text)}`,
      });
    }
  }

  /** A rewind takes away the turns from the chosen one on, and no other. */
  #checkDiscardings(): void {
    const { history, record, simulation } = this;
    for (const { threadId, from, turns, generation } of history.discardings.slice(
      this.#discardings,
    )) {
      this.#discardings += 1;
      if (history.thread(threadId).deleted) continue;
      const chosen = record.interruptions.some(
        (rewind) =>
          rewind.kind === "rewind" &&
          rewind.threadId === threadId &&
          rewind.from !== undefined &&
          rewind.from >= from &&
          turns.every(({ position }) => position >= rewind.from!),
      );
      if (chosen) continue;
      simulation.violation({
        invariant: "a-rewind-takes-only-what-follows",
        operation: "rewind",
        detail: `generation ${generation} has no turns from position ${from} on, which no user chose`,
      });
    }
  }

  #checkEnd(sent: Sent, input: StoredInput): void {
    if (input.state === "canceled") return;
    if (input.state === "failed" && this.sharing?.isOrphaned(input)) return;
    if (isUnfinished(input) && isLeftActive(this.history, input.threadId)) return;
    if (isUnfinished(input)) return this.#violation("a-message-ends", sent, `is ${input.state}`);
    const isDropped = input.state === "target-ended" && this.wasRefused(input.deliveryId);
    if (isDropped && KNOWN_FAULTS.has("failed-steer-is-dropped")) return;
    if (input.state === "failed" && this.answers.hasFailedUnstored?.(input.deliveryId)) return;
    if (input.state !== "admitted")
      return this.#violation("a-message-ends", sent, `is ${input.state} without an answer`);
    const turn = this.history.latest(input.threadId).turns.find(({ id }) => id === input.turnId);
    if (!turn?.messages.has(input.messageId))
      return this.#violation("a-message-has-one-place", sent, "is in no turn");
    const run = input.mode === "steer" ? input.runId! : input.requestId;
    const written = this.answers.written(run);
    if (!written) return this.#violation("a-message-ends", sent, "never reached the agent");
    if (input.mode === "steer" && !written.heard.has(input.id) && written.state !== "cancelled")
      return this.#violation("a-message-ends", sent, "ended, but the agent never read it");
    if (input.mode === "steer" || turn.state === "canceled") return;
    if (this.history.endless.has(turn.id)) return;
    if (ANSWER_STATES[written.state] === turn.state) return;
    this.#violation("a-message-ends", sent, `is ${turn.state}, but its run ${written.state}`);
  }

  #violation(invariant: string, { name, mode }: Sent, what: string): void {
    this.simulation.violation({ invariant, operation: mode, detail: `${name} ${what}` });
  }
}

/** Whether Core took output of an earlier start before the two newest starts had any. */
function hasOldOutput(input: StoredInput, history: AuthoritativeHistory): boolean {
  const seen = new Set<string>();
  let previous: Receipt | undefined;
  for (const receipt of history.receipts(input.requestId)) {
    const { attemptId, sequence } = receipt;
    if (attemptId === input.attemptId || attemptId === input.previousAttemptId) return false;
    const follows = !previous || sequence === 1 || sequence === previous.sequence + 1;
    if (attemptId !== previous?.attemptId && (seen.has(attemptId) || !follows)) return true;
    seen.add(attemptId);
    previous = receipt;
  }
  return false;
}

function brief(text: string): string {
  if (text.length <= 400) return JSON.stringify(text);
  return `${JSON.stringify(text.slice(0, 200))} to ${JSON.stringify(text.slice(-200))} (${text.length} characters)`;
}
