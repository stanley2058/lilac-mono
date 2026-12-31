import type { TurnSlot } from "@stanley2058/lilac-client-protocol";
import type { Database } from "bun:sqlite";
import type { ClientThread } from "../native-production";

type Message = Extract<TurnSlot, { kind: "ready" }>["messages"][number];

export type HistoryTurn = {
  readonly id: string;
  readonly position: number;
  readonly state: string;
  /** One line for each message, with what every reader must see. */
  readonly messages: ReadonlyMap<string, string>;
  /** By message, who wrote it. */
  readonly authors: ReadonlyMap<string, string | undefined>;
  /** All text of the agent. */
  readonly answer: string;
};

export type History = {
  readonly generation: number;
  readonly revision: number;
  readonly turns: readonly HistoryTurn[];
};

type StoredTurn = {
  readonly turnId: string;
  readonly position: number;
  readonly state: string;
  readonly messages: readonly Message[];
};

/** The row of a conversation, as far as a list of conversations shows it. */
export type StoredThread = {
  readonly id: string;
  readonly kind?: string;
  readonly starterId: string;
  readonly title: string;
  readonly archived: boolean;
  readonly deleted: boolean;
  /** Whether a rewind or a deletion is not through yet. */
  readonly mutationPending?: boolean;
  readonly activeRunId?: string;
  readonly historyGeneration: number;
  readonly revision: number;
  readonly updatedAt: number;
};

export type StoredInput = {
  readonly id: string;
  readonly commandId: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly deliveryId: string;
  readonly messageId: string;
  readonly position: number;
  readonly createdAt: number;
  readonly historyGeneration: number;
  readonly text: string;
  readonly authorId: string;
  readonly attachmentIds: readonly string[];
  readonly mode: "prompt" | "steer" | "followup";
  readonly runId?: string;
  readonly turnId?: string;
  readonly state: "uploading" | "queued" | "admitted" | "target-ended" | "canceled" | "failed";
  readonly completedAt?: number;
  /** The newest start of the output for this request, and the one before it. */
  readonly attemptId?: string;
  readonly previousAttemptId?: string;
};

/** A file that a user sends to a conversation. */
export type StoredUpload = {
  readonly id: string;
  readonly threadId: string;
  readonly ownerId: string;
  readonly historyGeneration: number;
  readonly state: "pending" | "ready" | "failed" | "canceled";
  readonly filename: string;
  readonly published: boolean;
  readonly createdAt: number;
};

/** A piece of output that Core took into the history. A start of the output counts its pieces from 1. */
export type Receipt = { readonly attemptId: string; readonly sequence: number };

const UNFINISHED: ReadonlySet<StoredInput["state"]> = new Set(["uploading", "queued", "admitted"]);

export function isUnfinished({ state, completedAt }: StoredInput): boolean {
  return completedAt === undefined && UNFINISHED.has(state);
}

export function isOpen({ state }: Pick<HistoryTurn, "state">): boolean {
  return state === "pending" || state === "running";
}

/** A rewind took these turns out of a conversation in one step. */
export type Discarding = {
  readonly threadId: string;
  readonly generation: number;
  /** The first position without a turn. */
  readonly from: number;
  readonly turns: readonly HistoryTurn[];
};

/** Large texts of activities leave out what a client loads on request, so only their outline counts. */
function describePart(part: Message["parts"][number]): string {
  if (part.type === "text") return part.text;
  if (part.type === "data-activity")
    return `[${part.data.kind} ${part.data.label} ${part.data.state}]`;
  if (part.type === "data-resource") return `[file ${part.data.name} ${part.data.state}]`;
  return `[${part.type}]`;
}

/** The text and the files of a message, from its line in a turn. */
export function contentOf(line: string): {
  readonly text: string;
  readonly files: readonly string[];
} {
  const [text = "", ...parts] = line.slice(line.indexOf(" ") + 1).split("|[file ");
  return { text, files: parts.map((part) => part.slice(0, part.lastIndexOf(" "))) };
}

function describeMessage({ role, parts }: Message): string {
  return `${role}: ${parts.map(describePart).join("|")}`;
}

function messagesOf(messages: readonly Message[]): ReadonlyMap<string, string> {
  return new Map(messages.map((message) => [message.id, describeMessage(message)]));
}

function answerOf(messages: readonly Message[]): string {
  return messages
    .filter(({ role }) => role === "assistant")
    .flatMap(({ parts }) => parts.map((part) => (part.type === "text" ? part.text : "")))
    .join("");
}

/**
 * What the database holds, read from its rows without production's store. It also remembers every state of a
 * conversation that it saw, and the turns that a rewind took away.
 */
export class AuthoritativeHistory {
  readonly #seen = new Map<string, History>();
  readonly #latest = new Map<string, History>();
  /** By turn, the first generation without it. */
  readonly discarded = new Map<string, number>();
  readonly discardings: Discarding[] = [];
  readonly #turns = new Map<string, { readonly json: string; readonly turn: HistoryTurn }>();
  #version = -1;
  threads: ReadonlyMap<string, StoredThread> = new Map();
  readonly #changes = new Map<string, readonly number[]>();
  inputs: readonly StoredInput[] = [];
  /** The conversations and the turns that a known fault keeps from their end. Nobody waits for them. */
  readonly blocked = new Set<string>();
  readonly endless = new Set<string>();
  /** The conversations that a known fault has left without a use. Every new message to them fails. */
  readonly broken = new Set<string>();
  /** Stays empty unless the case has files. */
  uploads: ReadonlyMap<string, StoredUpload> = new Map();
  hasFiles = false;

  constructor(
    private readonly database: Database,
    /** Every conversation that ever was in the database, in the order of its creation. */
    readonly order: string[],
  ) {}

  latest(threadId: string): History {
    const latest = this.#latest.get(threadId);
    if (!latest) throw new Error(`${threadId} is not in the database`);
    return latest;
  }

  at(threadId: string, generation: number, revision: number): History | undefined {
    return this.#seen.get(`${threadId} ${generation} ${revision}`);
  }

  thread(threadId: string): StoredThread {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error(`${threadId} is not in the database`);
    return thread;
  }

  /** What the users sent, no rewind discarded, and the database does not show as ended. */
  get pendingInputs(): readonly StoredInput[] {
    return this.inputs.filter((input) => {
      const { deleted, historyGeneration } = this.thread(input.threadId);
      if (deleted || this.blocked.has(input.threadId)) return false;
      return isUnfinished(input) && input.historyGeneration === historyGeneration;
    });
  }

  /** The conversations that take no message, because a rewind is not through yet. */
  get rewinding(): readonly StoredThread[] {
    return [...this.threads.values()].filter((one) => one.mutationPending && !one.deleted);
  }

  /** When the conversation changed for the last time but one. */
  changedBefore(threadId: string): number {
    return this.#changes.get(threadId)!.at(-2) ?? 0;
  }

  /** The turns that have no end yet, in every conversation that is left. */
  get openTurns(): ReadonlyArray<{ readonly threadId: string; readonly turn: HistoryTurn }> {
    return [...this.threads.values()]
      .filter(({ id, deleted }) => !deleted && !this.blocked.has(id))
      .flatMap(({ id }) =>
        this.latest(id)
          .turns.filter((turn) => isOpen(turn) && !this.endless.has(turn.id))
          .map((turn) => ({ threadId: id, turn })),
      );
  }

  /** Whether the conversation has a turn that a known fault keeps open. It seems to be at work then. */
  hasEndlessTurn(threadId: string): boolean {
    return this.latest(threadId).turns.some((turn) => isOpen(turn) && this.endless.has(turn.id));
  }

  /** Returns whether something was written since the last time. */
  observe(): boolean {
    const version = this.database
      .query<{ data_version: number }, []>("PRAGMA data_version")
      .get()!.data_version;
    if (version === this.#version) return false;
    this.#version = version;
    this.threads = new Map(
      this.#records<StoredThread>("thread").map((thread) => [thread.id, thread]),
    );
    for (const thread of this.threads.values()) {
      if (!this.order.includes(thread.id)) this.order.push(thread.id);
      const known = this.#changes.get(thread.id)?.at(-1);
      if (known !== thread.updatedAt) this.#changes.set(thread.id, [known ?? 0, thread.updatedAt]);
      this.#read(thread);
    }
    this.inputs = this.#records<StoredInput>("input");
    if (this.hasFiles)
      this.uploads = new Map(
        this.#records<StoredUpload>("upload").map((upload) => [upload.id, upload]),
      );
    return true;
  }

  /** The conversations that the list of this user hides because nothing happened in them for days. */
  settled(userId: string): ReadonlySet<string> {
    const rows = this.database
      .query<{ thread_id: string }, [string]>(
        "SELECT thread_id FROM native_thread_preferences WHERE user_id=? AND section='settled'",
      )
      .all(userId);
    return new Set(rows.map(({ thread_id: threadId }) => threadId));
  }

  /** The output of one request, in the order in which Core took it. */
  receipts(requestId: string): readonly Receipt[] {
    return this.database
      .query<{ event_id: string }, [string]>(
        "SELECT event_id FROM native_projection_receipts WHERE instr(event_id,?)=1 ORDER BY rowid",
      )
      .all(`[${JSON.stringify(requestId)},`)
      .map(({ event_id: id }) => {
        const [, attemptId, sequence] = JSON.parse(id) as [string, string, number];
        return { attemptId, sequence };
      });
  }

  #records<T>(kind: "thread" | "input" | "upload"): T[] {
    return this.database
      .query<{ data_json: string }, [string]>(
        "SELECT data_json FROM native_records WHERE kind=? ORDER BY json_extract(data_json,'$.value.createdAt'),position,rowid",
      )
      .all(kind)
      .map(({ data_json: json }) => (JSON.parse(json) as { value: T }).value);
  }

  #read(thread: StoredThread): void {
    const { id: threadId, historyGeneration: generation, revision } = thread;
    const key = `${threadId} ${generation} ${revision}`;
    if (this.#seen.has(key)) return;
    const rows = this.database
      .query<{ id: string; data_json: string }, [string]>(
        "SELECT id,data_json FROM native_records WHERE kind='turn' AND thread_id=? ORDER BY position",
      )
      .all(threadId);
    const history = {
      generation,
      revision,
      turns: rows.map(({ id, data_json: json }) => this.#turn(id, json)),
    };
    this.#compare(thread, this.#latest.get(threadId), history);
    this.#seen.set(key, history);
    this.#latest.set(threadId, history);
  }

  #compare({ id: threadId }: StoredThread, before: History | undefined, after: History): void {
    const kept = new Set(after.turns.map(({ id }) => id));
    const turns = (before?.turns ?? []).filter(({ id }) => !kept.has(id));
    for (const { id } of turns) this.discarded.set(id, after.generation);
    if (!before || before.generation === after.generation) return;
    const from = (after.turns.at(-1)?.position ?? -1) + 1;
    this.discardings.push({ threadId, generation: after.generation, from, turns });
  }

  #turn(id: string, json: string): HistoryTurn {
    const known = this.#turns.get(id);
    if (known?.json === json) return known.turn;
    const { value } = JSON.parse(json) as { value: StoredTurn };
    const { position, state, messages } = value;
    const answer = answerOf(messages);
    const authors = new Map(messages.map((message) => [message.id, message.metadata?.authorId]));
    const turn = { id, position, state, messages: messagesOf(messages), authors, answer };
    this.#turns.set(id, { json, turn });
    return turn;
  }
}

/** The first difference between what a client shows and the history at the same checkpoint. */
export function findDifference(
  view: Pick<ClientThread, "slotIds" | "get">,
  history: History,
): string | undefined {
  const turns = new Map(history.turns.map((turn) => [turn.id, turn]));
  const ranges: TurnSlot[] = [];
  const shown = new Set<string>();
  let previous = -1;
  for (const slotId of view.slotIds) {
    const slot = view.get(slotId);
    if (!slot) return `slot ${slotId} is missing`;
    if (slot.position <= previous) return `position ${slot.position} comes after ${previous}`;
    previous = slot.position;
    if (slot.kind !== "ready") {
      ranges.push(slot);
      continue;
    }
    const turn = turns.get(slot.turnId);
    if (!turn) return `turn ${slot.position} is not in the history`;
    shown.add(turn.id);
    const difference = compareTurn(slot, turn);
    if (difference) return difference;
  }
  for (const { id, position } of history.turns) {
    if (shown.has(id)) continue;
    const covered = ranges.some(
      (range) =>
        range.kind !== "ready" && range.position <= position && position < range.endPosition,
    );
    if (!covered) return `turn ${position} is missing`;
  }
  return undefined;
}

function compareTurn(
  slot: Extract<TurnSlot, { kind: "ready" }>,
  turn: HistoryTurn,
): string | undefined {
  if (slot.position !== turn.position)
    return `turn ${turn.position} is at position ${slot.position}`;
  if (slot.state !== turn.state)
    return `turn ${turn.position} is ${slot.state} instead of ${turn.state}`;
  const shown = messagesOf(slot.messages);
  const expected = [...turn.messages.keys()].filter((id) => !slot.partsCursor || shown.has(id));
  if ([...shown.keys()].join() !== expected.join())
    return `turn ${turn.position} has ${shown.size} messages instead of ${turn.messages.size}`;
  if (slot.partsCursor) return undefined;
  for (const [id, text] of shown) {
    if (text === turn.messages.get(id)) continue;
    return `turn ${turn.position} shows ${JSON.stringify(text)} instead of ${JSON.stringify(turn.messages.get(id))}`;
  }
  return undefined;
}
