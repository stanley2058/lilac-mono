import type { Logger } from "@stanley2058/simple-module-logger";
import type { SqliteAnswerStore } from "@stanley2058/lilac-request-delivery/answer-store";
import type {
  AnswerStoreFailed,
  StoredAnswer,
} from "@stanley2058/lilac-request-delivery/answer-store";
import { AnswerMessages } from "@stanley2058/lilac-surface-contracts/answer-messages";
import { formatBridgeTaggedErrorForLog } from "@stanley2058/lilac-surface-contracts/bridge-log";
import type { MsgRef } from "@stanley2058/lilac-surface-contracts/types";
import type { Result } from "better-result";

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
>;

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

/** The messages of an answer. They outlive Core only when a store has numbered the run. */
export function openAnswerMessages(input: {
  readonly openStore: () => RelayAnswerStore | undefined;
  readonly stored: StoredAnswer | null;
  readonly requestId: string;
  readonly toRef: (messageId: string) => MsgRef;
  readonly onRemoved: (ref: MsgRef) => void;
  readonly logger: Logger;
}): AnswerMessages {
  const { openStore, stored, requestId, toRef, logger } = input;
  const messages = (stored?.messages ?? []).map(({ messageId, ...message }) => ({
    ...message,
    ...(messageId === null ? {} : { ref: toRef(messageId) }),
  }));
  return new AnswerMessages(messages, {
    save: ({ ref, ...message }) => {
      const messageId = ref?.messageId ?? null;
      answerValueOr(
        openStore()?.saveMessage(requestId, { ...message, messageId }),
        undefined,
        logger,
        requestId,
      );
    },
    remove: ({ key, ref }) => {
      answerValueOr(openStore()?.removeMessage(key), undefined, logger, requestId);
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
