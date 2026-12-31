import type { Generation } from "../../engine/simulation";
import type { QuestionNews, SimulatedQuestions, StoredAnswer } from "../../models/questions";
import { Deadlines } from "./deadline";
import type { QuestionUsers } from "./question-users";
import type { Check, CoreState } from "./state";

type QuestionRow = {
  readonly id: string;
  readonly toolCallId: string;
  readonly deliveryId: string;
  readonly requestId: string;
  readonly mode: string;
  readonly state: string;
  readonly current: number;
  readonly answers: string;
  readonly messageId: string | null;
  readonly isDue: number;
};

/** As in question-cards.ts: the longest wait between two attempts, and the wait for an edit that comes late. */
const TRIES_WITHIN_MS = 60_000;
const RECHECKS_AFTER_MS = 2 * 60_000;

/** What a user has said with an answer that Core keeps. */
function valueOf({ answer }: StoredAnswer): string {
  return answer.kind === "option" ? answer.optionId : answer.text;
}

/**
 * Whether another request finds the answer where the run that asked has left it. The history keeps the answer to the
 * question of a cancelled run, but no reply to it, so the answer looks new to every message that goes on from there.
 */
export function isLeftByCancelledRun<News extends Pick<QuestionNews, "name" | "follows" | "call">>(
  news: News,
  all: readonly News[],
  asker: { readonly deliveryId: string; readonly isCancelled: boolean },
): boolean {
  if (!asker.isCancelled || asker.deliveryId === news.call.deliveryId) return false;
  return all.some(
    (other) =>
      other.call !== news.call && other.name === news.name && other.follows === news.follows,
  );
}

export type QuestionCheck = Check & { unfinished(): readonly string[] };

/** An answer counts once, reaches the run that asked, and the chat does not offer what is over. */
export function questionChecks(
  state: CoreState,
  questions: SimulatedQuestions,
  users: QuestionUsers,
): QuestionCheck {
  const { simulation, model, requests, cancelled } = state;
  /** The answers that Core has stored, which must not change. */
  const accepted = new Map<string, readonly StoredAnswer[]>();
  /** The questions that have ended, and the life of Core that ended them. */
  const ended = new Map<string, Generation>();
  const concluded = new Set<string>();
  const deadlines = new Deadlines(simulation);
  /** By the name of the question, also after Core has deleted the records of its request. */
  const known = new Map<string, QuestionRow>();
  let heard = 0;

  const violation = (invariant: string, operation: string, detail: string): never =>
    simulation.violation({ invariant, operation, detail });

  const rows = (): readonly QuestionRow[] => {
    if (!state.live) return [];
    return state.records.read<QuestionRow>(
      `SELECT question_call_id AS id, tool_call_id AS toolCallId, request_delivery_id AS deliveryId,
         request_id AS requestId, mode, state, current_index AS current, answers_json AS answers,
         message_id AS messageId, card_due AS isDue
       FROM agent_question_calls ORDER BY created_at, question_call_id`,
    );
  };

  const requireGivenAnswers = (name: string, row: QuestionRow): void => {
    const answers = JSON.parse(row.answers) as readonly StoredAnswer[];
    const known = accepted.get(row.id) ?? [];
    for (const [index, answer] of answers.entries()) {
      const before = known[index];
      if (before && JSON.stringify(before) !== JSON.stringify(answer))
        violation(
          "question-is-answered-once",
          row.mode,
          `The answer to ${answer.questionId} was ${valueOf(before)} and is now ${valueOf(answer)}`,
        );
      const isGiven = users.given.some(
        ({ question, part, value }) =>
          question === name && part === index + 1 && value === valueOf(answer),
      );
      if (!before && !isGiven)
        violation(
          "answer-is-what-the-user-said",
          row.mode,
          `Core has ${valueOf(answer)} for ${answer.questionId}, which nobody has said`,
        );
    }
    accepted.set(row.id, answers);
  };

  const requireFinalEnd = (name: string, row: QuestionRow): void => {
    if (row.state === "pending") {
      if (ended.has(row.id))
        violation("question-end-is-final", row.mode, `${name} is open again after its end`);
      return;
    }
    if (ended.has(row.id)) return;
    ended.set(row.id, questions.core!);
    simulation.note(`${name} is ${row.state}`);
  };

  /** What the model reads is what the user said. */
  const requireTrueNews = (): void => {
    for (const news of questions.news.slice(heard)) {
      heard += 1;
      const { call, name, answers } = news;
      const row = known.get(name);
      const stored = row ? (JSON.parse(row.answers) as readonly StoredAnswer[]) : [];
      if (row?.state === "answered" && JSON.stringify(answers) !== JSON.stringify(stored))
        violation(
          "answer-reaches-the-model",
          `${row.mode} content`,
          `The model reads ${JSON.stringify(answers) ?? news.status} for ${name}, but its user has said ${row.answers}`,
        );
      const inPrompt = questions.news.filter((other) => other.call === call && other.name === name);
      if (inPrompt.length > 1)
        violation("answer-comes-once", "prompt", `One prompt has the answer to ${name} twice`);
      const isKnown = questions.news.some(
        (other) =>
          other.name === name &&
          other.isFresh &&
          other.call.complete &&
          other.call.generation === call.generation &&
          other.call !== call,
      );
      // What another request has waited for is history here, also when that request has no answer yet.
      const asked = questions.asked.get(name);
      const isHistory = asked?.mode === "sync" && asked.deliveryId !== call.deliveryId;
      const deliveryId = asked?.deliveryId ?? "";
      const isCancelled = requests.get(deliveryId)?.outcome?.kind === "cancelled";
      const isLeft = isLeftByCancelledRun(news, questions.news, { deliveryId, isCancelled });
      if (news.isFresh && isKnown && !isHistory && !isLeft)
        violation("answer-comes-once", "run", `A model gets the answer to ${name} as new again`);
    }
  };

  /** A run that has asked does not end without what became of its question. */
  const requireConclusion = (name: string, row: QuestionRow): void => {
    const requestId = requests.get(row.deliveryId)?.requestId;
    const run = [...requests.values()].find(
      ({ requestId: id, outcome }) =>
        id === requestId && outcome?.kind === "completed" && !outcome.code,
    );
    if (!run || concluded.has(row.id)) return;
    concluded.add(row.id);
    if (cancelled.has(run.requestId)) return;
    const last = model.calls.findLast(
      ({ deliveryId, complete }) => deliveryId === run.id && complete,
    );
    if (!last?.results.includes(row.toolCallId)) return;
    const [news] = questions.news.filter((other) => other.call === last && other.name === name);
    if (news && (row.state !== "answered" || news.answers)) return;
    // A summary stands for what an earlier call of the run has read.
    const isRead = questions.news.some(
      (other) => other.name === name && other.call.deliveryId === run.id && other.call.complete,
    );
    if (last.isCompacted && isRead) return;
    violation(
      "answer-reaches-the-model",
      `${row.mode} ${row.state}`,
      `${run.inputs.join(" ")} is completed, but its last model call knows nothing of the end of ${name}`,
    );
  };

  /** Since when a delayed edit has hidden what the card of a question says. */
  const outdated = new Map<string, number>();
  const followEdits = (): void => {
    for (const id of outdated.keys()) if (!state.chat.rest.outdated.has(id)) outdated.delete(id);
    for (const id of state.chat.rest.outdated)
      if (!outdated.has(id)) outdated.set(id, simulation.now);
  };
  /** Until when Core has another attempt at a card that it knows to be due. */
  const triesBefore = (row: QuestionRow | undefined, ...messages: readonly string[]): number => {
    if (!row?.isDue) return 0;
    const rechecks = messages.flatMap((id) => outdated.get(id) ?? []);
    return Math.max(
      simulation.disturbedUntil + TRIES_WITHIN_MS,
      ...rechecks.map((at) => at + RECHECKS_AFTER_MS),
    );
  };

  /** The question of each message that has had its buttons. */
  const offered = new Map<string, string>();
  const requireTidyCards = (): void => {
    const { cards } = users;
    for (const { message, question } of cards) offered.set(message.id, question);
    for (const [id, question] of offered) {
      const row = known.get(question);
      const isTidy = row?.state === "pending" || !cards.some(({ message }) => message.id === id);
      deadlines.require(
        `offer ${id}`,
        isTidy,
        () =>
          violation(
            "ended-question-offers-nothing",
            `${row?.mode} ${row?.state}${row?.messageId ? "" : " unbound"}`,
            `${question} is ${row?.state}, but ${id} still has its buttons`,
          ),
        triesBefore(row, id),
      );
    }
    for (const [name, row] of known) {
      const isOpen = row.state === "pending";
      const isGone = requests.get(row.deliveryId)?.outcome !== undefined;
      const complain = (): void =>
        violation(
          "question-ends-with-its-request",
          row.mode,
          `${name} still waits, although its request has ended`,
        );
      deadlines.require(`end ${name}`, !isOpen || !isGone, complain, 0, state.live?.generation);
      const shown = cards.some(
        ({ question, part }) => question === name && part === row.current + 1,
      );
      deadlines.require(
        `show ${name}`,
        !isOpen || isGone || shown,
        () =>
          violation(
            "open-question-can-be-answered",
            row.mode,
            `${name}.${row.current + 1} waits for an answer, but no card in the chat takes one`,
          ),
        triesBefore(row, ...[...offered.keys()].filter((id) => offered.get(id) === name)),
      );
    }
  };

  return {
    unfinished: () => deadlines.open.map((what) => `the chat is not right about the ${what}`),
    check() {
      users.look();
      const live = state.live?.generation;
      for (const row of rows()) {
        const name = questions.byToolCall(row.toolCallId)?.name;
        if (name === undefined) return simulation.defect(`Nobody asked ${row.toolCallId}`);
        known.set(name, row);
        requireGivenAnswers(name, row);
        requireFinalEnd(name, row);
        requireConclusion(name, row);
      }
      requireTrueNews();
      if (!live?.alive) return;
      followEdits();
      requireTidyCards();
      // Whatever waits for a user is not stuck.
      if ([...known.values()].some((row) => row.state === "pending"))
        model.busyUntil = Math.max(model.busyUntil, simulation.now);
    },
  };
}
