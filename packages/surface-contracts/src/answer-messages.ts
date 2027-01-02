import type { MsgRef } from "./types";

export type AnswerMessage = {
  /** Identifies the creation, so that a repeated one gives the same message and not a second. */
  readonly key: string;
  /** What the message shows. A discarded one has none. */
  readonly part: string | null;
  readonly createdAt: number;
  /** Missing until the surface has said that the message exists. */
  readonly ref?: MsgRef;
};

/** Keeps the messages for a later start of Core. */
export type AnswerMessageStorage = {
  save(message: AnswerMessage): void;
  remove(message: AnswerMessage): void;
};

/** Short enough for a Discord nonce. */
function newKey(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 25);
}

/**
 * The messages of one answer. A message is recorded before it is created, so whoever goes on with the answer
 * finds each one, also after a crash.
 */
export class AnswerMessages {
  readonly #messages: Map<string, AnswerMessage>;
  readonly #storage: AnswerMessageStorage | undefined;
  readonly #removedIds = new Set<string>();
  readonly #textByLane = new Map<number, string>();
  /** Set when a message may not show what it has to, or may still change. */
  #recheckAt: number | undefined;

  constructor(messages: readonly AnswerMessage[] = [], storage?: AnswerMessageStorage) {
    this.#messages = new Map(messages.map((message) => [message.key, message]));
    this.#storage = storage;
  }

  list(): readonly AnswerMessage[] {
    return [...this.#messages.values()];
  }

  find(part: string): AnswerMessage | undefined {
    return this.list().find((message) => message.part === part);
  }

  /** The message of a part, which is a new one when the part has none. */
  claim(part: string): AnswerMessage {
    return this.find(part) ?? this.#save({ key: newKey(), part, createdAt: Date.now() });
  }

  /** Takes over a message that was recorded elsewhere. */
  adopt(part: string, ref: MsgRef): void {
    if (this.hasActiveRef(ref)) return;
    this.#save({ key: newKey(), part, createdAt: Date.now(), ref });
  }

  hasActiveRef(ref: MsgRef): boolean {
    return this.list().some(
      (message) => message.part !== null && message.ref?.messageId === ref.messageId,
    );
  }

  /** Gives a part the message that already shows it, also one that was going to be discarded. */
  take(part: string | null, ref: MsgRef): void {
    const unheard = part === null ? undefined : this.find(part);
    if (unheard?.ref?.messageId === ref.messageId) return;
    if (unheard) this.removed(unheard.key);
    const known = this.list().find((message) => message.ref?.messageId === ref.messageId);
    this.#save({ ...(known ?? { key: newKey(), createdAt: Date.now(), ref }), part });
  }

  /**
   * Discards the messages that the storage has no record of. One whose creation is recorded without its outcome can be
   * any of them, so then all stay.
   */
  discardUnrecorded(refs: readonly MsgRef[]): void {
    const recorded = this.list();
    if (recorded.some(({ ref }) => !ref)) return;
    const recordedIds = new Set(recorded.map(({ ref }) => ref?.messageId));
    for (const ref of refs) {
      if (recordedIds.has(ref.messageId)) continue;
      this.#save({ key: newKey(), part: null, createdAt: Date.now(), ref });
    }
  }

  created(key: string, ref: MsgRef): void {
    const message = this.#messages.get(key);
    if (message) this.#save({ ...message, ref });
  }

  /** Marks messages that must go. They stay recorded until they are removed. */
  discard(isDiscarded: (message: AnswerMessage) => boolean): void {
    for (const message of this.list()) {
      if (message.part !== null && isDiscarded(message)) this.#save({ ...message, part: null });
    }
  }

  removed(key: string): void {
    const message = this.#messages.get(key);
    if (!message) return;
    this.#messages.delete(key);
    // The key of a lost send and a later text match can both name the same physical message.
    const { ref, ...obsolete } = message;
    if (ref && this.list().some((other) => other.ref?.messageId === ref.messageId)) {
      this.#storage?.remove(obsolete);
      return;
    }
    if (ref) this.#removedIds.add(ref.messageId);
    this.#storage?.remove(message);
  }

  removedRef(ref: MsgRef): void {
    for (const message of this.list()) {
      if (message.ref?.messageId === ref.messageId) this.removed(message.key);
    }
  }

  wasRemoved(ref: MsgRef): boolean {
    return this.#removedIds.has(ref.messageId);
  }

  /** Keeps what an output has shown above the message that has moved the answer. */
  leaveText(lane: number, text: string): void {
    this.#textByLane.set(lane, text);
  }

  textAbove(lane: number): string {
    return [...this.#textByLane]
      .filter(([above]) => above < lane)
      .toSorted(([a], [b]) => a - b)
      .map(([, text]) => text)
      .join("\n");
  }

  recheckIn(delayMs: number): void {
    this.#recheckAt = Math.max(this.#recheckAt ?? 0, Date.now() + delayMs);
  }

  /** How long until somebody has to look at the messages again, or null when all are as they should be. */
  recheckDelayMs(): number | null {
    const isUnfinished = this.list().some(({ part, ref }) => part === null || !ref);
    if (!isUnfinished && this.#recheckAt === undefined) return null;
    return Math.max(0, (this.#recheckAt ?? 0) - Date.now());
  }

  #save(message: AnswerMessage): AnswerMessage {
    this.#messages.set(message.key, message);
    this.#storage?.save(message);
    return message;
  }
}
