import type { BrowserProfile } from "../../models/browser-storage";
import type { UploadReference } from "../../web-production";
import type { Deletions } from "./deletions";
import { KNOWN_FAULTS } from "./known-faults";
import type { Scene } from "./scene";

const DATABASE = "lilac-native-v1";

type DraftRow = {
  readonly key: string;
  readonly kind?: undefined;
  readonly text: string;
  readonly attachmentReferences?: readonly UploadReference[];
  readonly updatedAt: number;
};
type SendRow = {
  readonly key: string;
  readonly kind: "send";
  readonly threadId: string;
  readonly send: { readonly commandId: string; readonly text: string };
};

type StoredRow = {
  readonly key: string;
  readonly send?: SendRow["send"];
  readonly updatedAt?: number;
};

function threadOf(draftKey: string): string {
  return (JSON.parse(draftKey) as string[])[1]!;
}

/**
 * What a user wrote is in the browser until Core has it or the user drops it. It is there once, as a draft or
 * as a message, and one tab shows it.
 */
export class PageChecks {
  /** The texts that the browser has, by name, with their conversation. */
  #stored = new Map<string, string>();
  #version = -1;

  constructor(
    private readonly scene: Scene,
    private readonly profile: BrowserProfile,
    /** The browser stores everything that a page asks for. */
    private readonly isReliable: boolean,
  ) {}

  /** Since when the browser has the text of a field. */
  readonly #storedAt = new Map<string, { readonly text: string; readonly at: number }>();

  /** The conversations whose field has a text that the next page finds. */
  readonly drafts = new Map<string, DraftRow>();

  check(): void {
    this.#checkTabs();
    if (this.profile.version === this.#version) return;
    const rows = this.profile.rows(DATABASE, "drafts") as ReadonlyArray<DraftRow | SendRow>;
    if (!rows) return;
    this.#version = this.profile.version;
    this.#checkRows(rows);
  }

  #checkRows(rows: ReadonlyArray<DraftRow | SendRow>): void {
    const { simulation, record, history } = this.scene;
    const stored = new Map<string, string>();
    this.drafts.clear();
    // A tab goes on showing what another one has sent, and stores it again when its user adds a file.
    const isShared = (threadId: string): boolean =>
      this.scene.files !== undefined && record.isContended(threadId);
    for (const row of rows) {
      const isSend = row.kind === "send";
      const threadId = isSend ? row.threadId : threadOf(row.key);
      const name = isSend ? row.send.text : row.text;
      if (!isSend) {
        this.drafts.set(threadId, row);
        if (this.#storedAt.get(threadId)?.text !== name)
          this.#storedAt.set(threadId, { text: name, at: simulation.wallNow });
      }
      if (stored.has(name) && this.isReliable && !isShared(threadId))
        simulation.violation({
          invariant: "a-text-is-in-the-browser-once",
          operation: isSend ? "message" : "draft",
          detail: `${name} is a message and a draft`,
        });
      stored.set(name, threadId);
    }
    const before = this.#stored;
    this.#stored = stored;
    for (const [name, threadId] of before) {
      if (stored.has(name) || this.#isGone(name, threadId)) continue;
      const sent = record.named(name);
      if (this.scene.signOuts?.isForgetting) continue;
      // A page that cannot store a message still has it, until the page ends.
      if (sent && !this.isReliable) continue;
      if (sent && history.inputs.some(({ commandId }) => commandId === sent.commandId)) continue;
      if (!sent && this.#gaveWay(name, threadId)) continue;
      simulation.violation({
        invariant: "a-written-text-is-not-lost",
        operation: sent ? "message" : "draft",
        detail: `${name} is neither in the browser nor in Core`,
      });
    }
  }

  /** Whether the page tried again to store a message from the same field. Each such message counts once. */
  #gaveWay(name: string, threadId: string): boolean {
    if (!KNOWN_FAULTS.has("message-stored-late-deletes-a-newer-draft")) return false;
    const { refused } = this.profile;
    const index = refused.findIndex(({ store, row }) => {
      const { kind, threadId: field, send } = row as Partial<SendRow>;
      return store === "drafts" && kind === "send" && field === threadId && send!.text !== name;
    });
    if (index === -1) return false;
    refused.splice(index, 1);
    return true;
  }

  /** Whether nobody looks for this text any more. The last of two tabs that write in one field wins. */
  #isGone(name: string, threadId: string): boolean {
    const { record, history } = this.scene;
    return (
      this.scene.signOuts?.isForgetting === true ||
      record.dropped.has(name) ||
      record.isContended(threadId) ||
      history.threads.get(threadId)?.deleted === true
    );
  }

  #checkTabs(): void {
    const { simulation, live, record, history } = this.scene;
    const shown = new Map<string, string>();
    for (const { page, name: tab, browser } of live) {
      // A page that goes makes room for what only it has.
      if (page && !page.keepsCopies && this.isReliable && !browser.isLeaving)
        simulation.violation({
          invariant: "a-working-browser-keeps-its-copies",
          operation: "browser database",
          detail: `${tab} no longer stores conversations, although nothing failed`,
        });
      for (const { entry } of page?.unconfirmed ?? []) {
        const { commandId, text, state, restored } = entry;
        const other = shown.get(commandId);
        if (other)
          simulation.violation({
            invariant: "one-tab-shows-a-message",
            operation: state,
            detail: `${text} waits in ${other} and in ${tab}`,
          });
        shown.set(commandId, tab);
        if (state !== "rejected" || !restored) continue;
        const sent = record.sent.get(commandId)!;
        if (sent.isMistaken || !history.inputs.some((input) => input.commandId === commandId))
          continue;
        sent.isMistaken = true;
        if (KNOWN_FAULTS.has("sent-message-is-shown-as-unsent")) continue;
        simulation.violation({
          invariant: "a-sent-message-is-not-shown-as-unsent",
          operation: "restored message",
          detail: `${tab} says that ${text} was not sent, but Core has it`,
        });
      }
    }
  }

  /** What the browser still has at the end, although no page needs it. */
  leftOver(deletions: Deletions): string[] {
    if (!this.isReliable) return [];
    const { history, record } = this.scene;
    const deleted = [...history.threads.values()].filter((thread) => thread.deleted);
    const found: string[] = [];
    for (const store of ["threads", "slots", "drafts"]) {
      const rows = this.profile.rows(DATABASE, store) as readonly StoredRow[] | undefined;
      if (!rows) return ["the browser still writes"];
      for (const { key, send, updatedAt } of rows) {
        if (store === "drafts" && send) found.push(`${send.text} is still in the browser`);
        const gone = deleted.find(({ id }) => key.includes(id));
        if (!gone || deletions.areCopiesExcused(gone.id)) continue;
        const storedAt = Math.max(updatedAt ?? 0, this.#storedAt.get(gone.id)?.at ?? 0);
        if (store === "drafts" && deletions.isDraftExcused(gone.id, storedAt)) continue;
        found.push(`the browser still has ${this.scene.nameOf(gone.id)} in ${store}`);
      }
    }
    for (const [name, threadId] of record.left)
      if (!this.#stored.has(name) && !record.named(name) && !this.#isGone(name, threadId))
        found.push(`the browser lost the draft ${name}`);
    return [...new Set(found)];
  }
}
