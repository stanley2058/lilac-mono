import { Database } from "bun:sqlite";
import type { SimulatedBlobs } from "../../models/blob-store";
import type { ClientSession } from "../../models/native-client";
import { fileName } from "../../models/native-files";
import type { StoredUpload } from "../../models/native-history";
import type { WebDraft } from "../../native-production";
import type { Attachment, UploadReference } from "../../web-production";
import { KNOWN_FAULTS } from "./known-faults";
import { viewOf, type Scene } from "./scene";

/** `NATIVE_UPLOAD_STAGING_MS`: how long Core keeps a file that no message has. */
const STAGING_MS = 24 * 60 * 60_000;
const SIZES = [90, 900, 9_000];
/** The answers with which a server says that it cannot tell now. */
const UNAUTHORIZED = 401;
const FIRST_SERVER_ERROR = 500;
/** A page that is online tries a file again on its own within this time, or never. */
const PATIENCE_MS = 60_000;

type ShownFile = {
  readonly name: string;
  readonly threadId: string;
  readonly generation: number;
  readonly readyAt: number;
};

export type FailedFile = { readonly threadId: string; readonly file: Attachment };

/** The files that the users made, and what the pages said about them. */
export class FileChecks {
  readonly #texts = new Map<string, string>();
  /** The files that a page showed as uploaded in full, by the ID of the upload. */
  readonly #shown = new Map<string, ShownFile>();

  /** The uploaded files in fields that a user left, by the text beside them. */
  readonly #left = new Map<
    string,
    { readonly threadId: string; readonly names: readonly string[] }
  >();
  /** The failed files that a page tries again on its own, and since when they wait. */
  readonly #waiting = new Map<string, number>();

  constructor(
    private readonly scene: Scene,
    private readonly isReliable: boolean,
    private readonly blobs: SimulatedBlobs,
    /** The database with what the agent read */
    private readonly transcripts: string,
  ) {}

  /** Each file has bytes of its own, which begin with its name. */
  make(name: string): File {
    const size = SIZES[this.#texts.size % SIZES.length]!;
    const text = `${name}\n${`part of ${name}. `.repeat(Math.ceil(size / 20))}`;
    this.#texts.set(name, text);
    return new File([text], name, { type: "text/plain" });
  }

  shows(threadId: string, { resourceId, name, staging }: UploadReference): void {
    const { simulation, history } = this.scene;
    const state = history.uploads.get(resourceId)?.state;
    if (state === "pending" || state === "failed")
      simulation.violation({
        invariant: "a-ready-file-is-in-core",
        operation: "upload",
        detail: `a page shows ${name} as ready, but it is ${state}`,
      });
    this.#shown.set(resourceId, {
      name,
      threadId,
      generation: staging?.historyGeneration ?? 0,
      readyAt: simulation.wallNow,
    });
  }

  /** The user closes the page. The next one has to show the files that this one had uploaded. */
  leaves({ page }: ClientSession): void {
    if (!page || !this.isReliable) return;
    for (const [threadId, { text }] of page.files.fields) {
      const ready = page.files.of(threadId).filter(({ state }) => state === "ready");
      if (text) this.#left.set(text, { threadId, names: ready.map(fileName) });
    }
  }

  /** The conversations whose field had files when its user left. */
  get left(): readonly string[] {
    const withFiles = [...this.#left.values()].filter(({ names }) => names.length > 0);
    return [...new Set(withFiles.map(({ threadId }) => threadId))];
  }

  finds(threadId: string, { text, attachmentReferences = [] }: WebDraft): void {
    const names = attachmentReferences.map(({ name }) => name);
    const lost = this.#left.get(text)?.names.filter((name) => !names.includes(name)) ?? [];
    this.#left.delete(text);
    if (lost.length === 0 || this.scene.record.isContended(threadId)) return;
    this.scene.simulation.violation({
      invariant: "a-draft-keeps-its-files",
      operation: "field",
      detail: `${text} was left with ${describe(lost)}, and is found without`,
    });
  }

  /** After each change of the database: a message has the files that its user saw with it. */
  check(): void {
    const { history, record, simulation } = this.scene;
    for (const { commandId, attachmentIds, mode, threadId } of history.inputs) {
      const sent = record.sent.get(commandId);
      if (!sent || history.thread(threadId).deleted) continue;
      const stored = attachmentIds.map((id) => history.uploads.get(id)?.filename ?? "nothing");
      if (stored.join() === sent.files.join()) continue;
      simulation.violation({
        invariant: "a-message-has-its-files",
        operation: mode,
        detail: `${sent.name} was sent with ${describe(sent.files)}, and is stored with ${describe(stored)}`,
      });
    }
  }

  /** The files that this page offers to open, in its field and in the conversation. */
  visible(session: ClientSession): readonly string[] {
    const { threadId, page } = session;
    if (!threadId) return [];
    const view = viewOf(session);
    const slots = (view?.slotIds ?? []).map((id) => view!.get(id));
    const sent = slots.flatMap((slot) => (slot?.kind === "ready" ? slot.messages : []));
    const inMessages = sent
      .flatMap(({ parts }) => parts)
      .flatMap((part) =>
        part.type === "data-resource" && part.data.state === "ready" ? [part.data.resourceId] : [],
      );
    const inField = (page?.files.of(threadId) ?? [])
      .filter(({ state }) => state === "ready")
      .flatMap(({ resourceId }) => resourceId ?? []);
    return [...new Set([...inMessages, ...inField])];
  }

  /** Opens a file as the page does. Returns whether the user has seen it, or never will. */
  async open(session: ClientSession, id: string): Promise<boolean> {
    const { native } = this.scene;
    const { failures } = this.blobs;
    const response = await fetch(native.web.http.resourceUrl(id)).catch(() => undefined);
    const body = await response?.text();
    if (!response || response.status >= FIRST_SERVER_ERROR) return false;
    // Core answers with 404 when its storage fails, too. The page lets its user try again.
    if (!response.ok && this.blobs.failures > failures) return false;
    const hasSession = this.scene.signOuts?.hasSession(session.name) !== false;
    if (response.status === UNAUTHORIZED && !hasSession) return true;
    const upload = this.scene.history.uploads.get(id);
    const name = upload?.filename ?? this.#shown.get(id)?.name ?? id;
    if (response.ok) {
      this.#compare(name, body!);
      return true;
    }
    if (this.#isGone(upload)) return true;
    this.scene.simulation.violation({
      invariant: "a-ready-file-can-be-read",
      operation: upload?.published ? "file of a message" : "file in a field",
      detail: `${session.generation.id} shows ${name} as ready, but gets ${response.status}: ${body}`,
    });
  }

  #compare(name: string, body: string): void {
    if (body === this.#texts.get(name)) return;
    this.scene.simulation.violation({
      invariant: "a-file-keeps-its-bytes",
      operation: "download",
      detail: `${name} has ${body.length} other bytes: ${JSON.stringify(body.slice(0, 80))}`,
    });
  }

  /** Whether Core may have thrown the file away. */
  #isGone(upload: StoredUpload | undefined): boolean {
    const { history, simulation } = this.scene;
    if (!upload) return true;
    const { deleted, historyGeneration } = history.thread(upload.threadId);
    if (deleted) return true;
    if (upload.published) return false;
    if (upload.historyGeneration !== historyGeneration) return true;
    return simulation.wallNow - upload.createdAt >= STAGING_MS;
  }

  /** A file in a field of this page that has to be uploaded again. */
  failed({ page }: ClientSession): FailedFile | undefined {
    const { history } = this.scene;
    for (const threadId of page?.files.fields.keys() ?? []) {
      if (history.threads.get(threadId)?.deleted) continue;
      const file = page!.files.of(threadId).find(({ state }) => state === "failed");
      if (file && !this.#isTriedAgain(file)) return { threadId, file };
    }
    return undefined;
  }

  /** Whether Core gave this file up, although somebody still has it in a field. */
  isGivenUp({ resourceId }: Attachment): boolean {
    if (!KNOWN_FAULTS.has("stop-cancels-the-files-in-a-field") || !resourceId) return false;
    return this.scene.history.uploads.get(resourceId)?.state === "canceled";
  }

  /** Whether the page may still try this file on its own, when Core was not done with an earlier try. */
  #isTriedAgain(file: Attachment): boolean {
    const { native, simulation } = this.scene;
    if (file.error !== native.web.http.UPLOAD_ALREADY_ACTIVE_ERROR) return false;
    if (KNOWN_FAULTS.has("file-waits-for-another-reconnect")) return false;
    const since = this.#waiting.get(file.key) ?? simulation.now;
    this.#waiting.set(file.key, since);
    if (simulation.now - since < PATIENCE_MS) return true;
    return simulation.violation({
      invariant: "a-page-tries-a-file-again",
      operation: "field",
      detail: `${fileName(file)} waits since ${since} ms, although the page is online`,
    });
  }

  /** The files of a message that no page sends any more. The message waits for them. */
  abandoned(): ReadonlyArray<{ readonly threadId: string; readonly inputId: string }> {
    const { history, live } = this.scene;
    const active = new Set(
      live
        .flatMap(({ page }) => history.order.flatMap((id) => page?.files.pool.get(id) ?? []))
        .map(({ resourceId }) => resourceId),
    );
    return history.pendingInputs
      .filter(({ state, attachmentIds }) => {
        if (state !== "uploading") return false;
        const missing = attachmentIds.filter((id) => history.uploads.get(id)?.state !== "ready");
        return missing.length > 0 && missing.every((id) => !active.has(id));
      })
      .map(({ threadId, id }) => ({ threadId, inputId: id }));
  }

  /** A day after the last message, the storage has the files of messages and no others. */
  leftOver(): string[] {
    const { history } = this.scene;
    const allowed = new Map<string, number>();
    for (const { filename, threadId, id } of history.uploads.values())
      if (!history.thread(threadId).deleted && this.#isUsed(id, threadId))
        allowed.set(filename, (allowed.get(filename) ?? 0) + 1);
    const found: string[] = [];
    for (const [key, bytes] of this.blobs.kept) {
      if (this.#isUnheard(key)) continue;
      const [name] = new TextDecoder().decode(bytes.subarray(0, 100)).split("\n");
      if (!this.#texts.has(name!)) continue;
      const count = allowed.get(name!) ?? 0;
      if (count === 0 && !this.#isInTranscript(name!))
        found.push(`the storage still has ${name} in ${key.split("/")[0]}`);
      allowed.set(name!, count - 1);
    }
    return found;
  }

  #isUnheard(key: string): boolean {
    if (!KNOWN_FAULTS.has("unheard-adoption-keeps-the-file")) return false;
    return this.blobs.unheard.has(key.slice(key.lastIndexOf("/") + 1));
  }

  /** Production keeps a transcript for weeks, also that of a deleted conversation. Its files stay as long. */
  #isInTranscript(name: string): boolean {
    using database = new Database(this.transcripts, { readonly: true });
    const query =
      "SELECT 1 FROM core_transcript_resource_refs JOIN core_resources USING (resource_id) WHERE filename=?";
    return database.query(query).get(name) !== null;
  }

  #isUsed(id: string, threadId: string): boolean {
    const { history } = this.scene;
    const input = history.inputs.find(({ attachmentIds }) => attachmentIds.includes(id));
    if (!input) return false;
    // The page puts the files of a message that a rewind takes away back into its field.
    if (input.historyGeneration < history.thread(threadId).historyGeneration) return true;
    const isShown = history
      .latest(threadId)
      .turns.some(({ messages }) => messages.has(input.messageId));
    if (isShown || input.state !== "canceled") return true;
    return KNOWN_FAULTS.has("removed-message-keeps-its-files");
  }
}

function describe(files: readonly string[]): string {
  return files.length === 0 ? "no file" : files.join(" and ");
}
