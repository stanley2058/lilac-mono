import { Database } from "bun:sqlite";
import type { ClientSession } from "../../models/native-client";
import { isUnfinished, type StoredInput } from "../../models/native-history";
import { OWNER } from "../../native-production";
import { KNOWN_FAULTS } from "./known-faults";
import type { Scene } from "./scene";

export type Role = "read" | "edit";
type GrantRow = { readonly thread_id: string; readonly user_id: string; readonly grant_mode: Role };

/** Who may read and write which conversation, now and at each earlier state of it. */
export class Sharing {
  readonly #reader: Database;
  #grants = new Map<string, Role>();
  /** The states of the conversations that somebody may not see, by user. */
  readonly #hidden = new Set<string>();
  /** The conversations that somebody could read at some time, by user. */
  readonly #shown = new Set<string>();
  readonly #inputs = new Set<string>();
  /** The messages whose author may no longer write in their conversation. */
  readonly #orphaned = new Set<string>();
  /** The unfinished messages whose author may still write. */
  readonly #open = new Set<string>();
  readonly #writable = new Set<string>();
  readonly #lostWrite = new Set<string>();
  /** By conversation that was shut: the client that Core has to tell, with the number of its connection. */
  readonly #told = new Map<
    string,
    { readonly session?: ClientSession; readonly connection: number }
  >();

  constructor(
    private readonly scene: Scene,
    readonly guest: string,
    file: string,
  ) {
    this.#reader = new Database(file, { readonly: true });
  }

  close(): void {
    this.#reader.close();
  }

  roleOf(threadId: string): Role | undefined {
    return this.#grants.get(`${this.guest} ${threadId}`);
  }

  /** The owner reads and writes in every conversation, and who began one does in that. */
  canRead(user: string, threadId: string): boolean {
    const { starterId, kind } = this.scene.history.thread(threadId);
    if (starterId === user) return true;
    if (kind === "dm") return false;
    return user === OWNER || this.#grants.has(`${user} ${threadId}`);
  }

  canWrite(user: string, threadId: string): boolean {
    if (!this.canRead(user, threadId)) return false;
    const { starterId } = this.scene.history.thread(threadId);
    return user === OWNER || starterId === user || this.roleOf(threadId) === "edit";
  }

  /**
   * Whether the author of a message lost the right to write before the message had an end. A message that steers
   * a run ends with it.
   */
  isOrphaned({ id, runId }: StoredInput): boolean {
    if (this.#orphaned.has(id)) return true;
    const run = this.scene.history.inputs.find(({ requestId }) => requestId === runId);
    return run !== undefined && this.#orphaned.has(run.id);
  }

  /** After each change of the database. */
  observe(): void {
    const { history } = this.scene;
    this.#grants = new Map(
      this.#reader
        .query<GrantRow, []>("SELECT * FROM native_grants ORDER BY thread_id,user_id")
        .all()
        .map((row) => [`${row.user_id} ${row.thread_id}`, row.grant_mode]),
    );
    for (const { id, historyGeneration, revision } of history.threads.values()) {
      if (this.canWrite(this.guest, id)) this.#writable.add(id);
      else if (this.#writable.has(id)) this.#lostWrite.add(id);
      if (this.canRead(this.guest, id)) {
        this.#shown.add(id);
        this.#told.delete(id);
      } else {
        this.#hidden.add(`${id} ${historyGeneration} ${revision}`);
        if (this.#shown.has(id) && !this.#told.has(id)) {
          this.#told.set(id, this.#listener());
        }
      }
    }
    for (const input of history.inputs) this.#checkInput(input);
  }

  #listener(): { readonly session?: ClientSession; readonly connection: number } {
    const session = this.scene.live.find(
      ({ user, client }) => user === this.guest && client?.connectionState === "online",
    );
    return { session, connection: session?.connections ?? 0 };
  }

  /** Whether this client still has a conversation that was shut because Core did not tell it. */
  isExcused(session: ClientSession, threadId: string): boolean {
    if (!KNOWN_FAULTS.has("deletion-is-not-announced")) return false;
    const told = this.#told.get(threadId);
    return told?.session !== session || told.connection !== session.connections;
  }

  /** A message of somebody who may no longer write there, which holds up all that come after it. */
  get blocked(): StoredInput | undefined {
    const { history } = this.scene;
    return history.pendingInputs.find(
      ({ id, state, mode, runId, authorId, threadId }) =>
        state === "admitted" &&
        mode === "steer" &&
        this.#orphaned.has(id) &&
        history.thread(threadId).activeRunId !== runId &&
        !this.canWrite(authorId, threadId),
    );
  }

  /** Whether the author of a message lost the right to write after a client had sent it. */
  lostWrite(user: string, threadId: string): boolean {
    return user === this.guest && this.#lostWrite.has(threadId);
  }

  #checkInput(input: StoredInput): void {
    const { id, authorId, threadId, commandId } = input;
    const { history, record, simulation } = this.scene;
    const isNew = !this.#inputs.has(id);
    this.#inputs.add(id);
    if (history.thread(threadId).deleted) return;
    if (this.canWrite(authorId, threadId)) {
      if (isUnfinished(input)) this.#open.add(id);
      else this.#open.delete(id);
      return;
    }
    // Core can end a message in the same step that takes the right away.
    if (isUnfinished(input) || this.#open.delete(id)) this.#orphaned.add(id);
    const sent = record.sent.get(commandId);
    if (!isNew || !sent) return;
    simulation.violation({
      invariant: "only-a-writer-writes",
      operation: "message",
      detail: `${sent.name} of ${authorId} is in ${this.scene.nameOf(threadId)}, where its author cannot write`,
    });
  }

  /** What a client shows, its user could read at that moment. */
  check(): void {
    for (const session of this.scene.live)
      if (session.user === this.guest) this.#checkViews(session);
  }

  #checkViews(session: ClientSession): void {
    const { simulation } = this.scene;
    for (const [threadId, { checkpoint }] of session.threads()) {
      if (!checkpoint) continue;
      const { historyGeneration, projectionRevision } = checkpoint;
      if (!this.#hidden.has(`${threadId} ${historyGeneration} ${projectionRevision}`)) continue;
      simulation.violation({
        invariant: "nobody-reads-without-access",
        operation: "conversation",
        detail: `${session.generation.id} shows ${this.scene.nameOf(threadId)} at revision ${projectionRevision}, which its user cannot read`,
      });
    }
    for (const { id, title } of session.list?.threads ?? []) {
      if (this.#shown.has(id) || !this.scene.history.threads.has(id)) continue;
      simulation.violation({
        invariant: "nobody-reads-without-access",
        operation: "list",
        detail: `${session.generation.id} lists ${title}, which its user could never read`,
      });
    }
  }
}
