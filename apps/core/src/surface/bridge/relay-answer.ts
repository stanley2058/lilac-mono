import type { Logger } from "@stanley2058/simple-module-logger";
import type { SqliteAnswerStore } from "@stanley2058/lilac-request-delivery/answer-store";
import type {
  AnswerStoreFailed,
  StoredAnswer,
} from "@stanley2058/lilac-request-delivery/answer-store";
import { AnswerMessages } from "@stanley2058/lilac-surface-contracts/answer-messages";
import { formatBridgeTaggedErrorForLog } from "@stanley2058/lilac-surface-contracts/bridge-log";
import type { MsgRef } from "@stanley2058/lilac-surface-contracts/types";
import { Result } from "better-result";

export type RelayAnswerStore = Pick<
  SqliteAnswerStore,
  | "get"
  | "listUnsettled"
  | "requestOfMessage"
  | "beginUnstoredRun"
  | "settle"
  | "cancel"
  | "recordMove"
  | "saveMessage"
  | "removeMessage"
> &
  Partial<Pick<SqliteAnswerStore, "recordDisruption">>;

export const ANSWER_REPAIR_MS = 24 * 60 * 60_000;

/** Another delivery, such as a late Cancel, can keep the request open after the answer ended. */
export function repairDeadline(answer: StoredAnswer): number {
  if (answer.terminalAt !== null) return answer.terminalAt + ANSWER_REPAIR_MS;
  // Older answers can outlive their receipt. A restart cannot give them another day.
  return answer.ended ? answer.startedAt + ANSWER_REPAIR_MS : Infinity;
}

/** A failure costs only what a later start of Core knows, so it does not end the relay. */
export function answerValueOr<T>(
  result: Result<T, AnswerStoreFailed> | undefined,
  fallback: T,
  logger: Logger,
  requestId?: string,
): T {
  if (!result) return fallback;
  return result.match({
    ok: (value) => value,
    err: (error) => {
      logger.warn("answer store failed", formatBridgeTaggedErrorForLog(error, { requestId }));
      return fallback;
    },
  });
}

type AnswerWrite = {
  readonly write: (store: RelayAnswerStore) => Result<void, AnswerStoreFailed>;
  /** Whether the store has another answer by now, which must not get the write. */
  readonly isOutdated: (answer: StoredAnswer | null) => boolean;
};

/** The writes that the store has refused, by request. They are repeated in their order, before any other one. */
export class AnswerWrites {
  readonly #refused = new Map<string, AnswerWrite[]>();

  constructor(
    private readonly context: {
      readonly store: RelayAnswerStore;
      readonly logger: Logger;
      /** Has to call {@link repeat} for the request. */
      readonly repeatLater: (requestId: string, attempt: number) => void;
    },
  ) {}

  add(requestId: string, write: AnswerWrite): void {
    const refused = this.#refused.get(requestId);
    if (refused) {
      refused.push(write);
      this.repeat(requestId);
      return;
    }
    if (this.#takes(requestId, write)) return;
    this.#refused.set(requestId, [write]);
    this.context.repeatLater(requestId, 0);
  }

  /** Whether the store has all that it was given. */
  repeat(requestId: string, attempt = 0): boolean {
    const refused = this.#refused.get(requestId);
    if (!refused) return true;
    const { store, logger, repeatLater } = this.context;
    const answer = answerValueOr(store.get(requestId), undefined, logger, requestId);
    while (answer !== undefined && refused[0]) {
      if (!refused[0].isOutdated(answer) && !this.#takes(requestId, refused[0])) break;
      refused.shift();
    }
    if (refused.length === 0) {
      this.#refused.delete(requestId);
      return true;
    }
    repeatLater(requestId, attempt);
    return false;
  }

  #takes(requestId: string, { write }: AnswerWrite): boolean {
    const { store, logger } = this.context;
    const written = write(store).map(() => true);
    return answerValueOr(written, false, logger, requestId);
  }
}

/** The messages of an answer. They outlive Core only when a store has numbered the run. */
export function openAnswerMessages(input: {
  readonly write: (write: AnswerWrite["write"]) => void;
  readonly stored: StoredAnswer | null;
  readonly requestId: string;
  readonly toRef: (messageId: string) => MsgRef;
  readonly onRemoved: (ref: MsgRef) => void;
}): AnswerMessages {
  const { write, stored, requestId, toRef } = input;
  const messages = (stored?.messages ?? []).map(({ messageId, ...message }) => ({
    ...message,
    ...(messageId === null ? {} : { ref: toRef(messageId) }),
  }));
  return new AnswerMessages(messages, {
    save: ({ ref, ...message }) => {
      const messageId = ref?.messageId ?? null;
      write((store) => store.saveMessage(requestId, { ...message, messageId }));
    },
    remove: ({ key, ref }) => {
      write((store) => store.removeMessage(key));
      if (ref) input.onRemoved(ref);
    },
  });
}

/** Text that ends what the run has said stands below it. */
export function withAddedText(text: string, added: string): string {
  const said = text.trimEnd();
  return said && added ? `${said}\n\n${added}` : said || added;
}

export function missingFilesNotice(filenames: readonly string[]): string {
  return filenames
    .map((filename) => `Could not attach \`${filename.replaceAll("`", "")}\`.`)
    .join("\n");
}

/** An inline answer above a message that has steered the run, by the part of the text that it shows. */
export type EndedLane = {
  readonly lane: number;
  readonly replyTo: MsgRef | undefined;
  readonly start: number;
  readonly end: number;
  readonly text: string;
};

/** The earlier parts of the answer whose text has changed after it moved. */
export function changedLanes(lanes: readonly EndedLane[], fullText: string): readonly EndedLane[] {
  return lanes
    .map((lane) => ({ ...lane, text: fullText.slice(lane.start, lane.end) }))
    .filter(({ text }, index) => text.trim() !== lanes[index]!.text.trim());
}

/** The ranges after the run has taken back all behind `length`. What it says next stands below the last steer. */
export function shortenLanes(lanes: readonly EndedLane[], length: number): readonly EndedLane[] {
  return lanes.map((lane) => ({
    ...lane,
    start: Math.min(lane.start, length),
    end: Math.min(lane.end, length),
  }));
}

const CONTINUE_FIRST_DELAY_MS = 5_000;
const CONTINUE_MAX_DELAY_MS = 60_000;
/** After this many attempts, only a long outage or a lasting refusal is left. */
const CONTINUE_OFTEN_ATTEMPTS = 10;
const CONTINUE_RARELY_DELAY_MS = 60 * 60_000;

export function continueDelayMs(attempt: number): number {
  if (attempt >= CONTINUE_OFTEN_ATTEMPTS) return CONTINUE_RARELY_DELAY_MS;
  return Math.min(CONTINUE_MAX_DELAY_MS, CONTINUE_FIRST_DELAY_MS * 2 ** attempt);
}
