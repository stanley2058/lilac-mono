import type { Generation } from "../../engine/simulation";
import type { NativeInput } from "@stanley2058/lilac-client-protocol";
import { OWNER, type SubmitOutcome } from "../../native-production";

/** What a user sent, and what the client said about it. */
export type Sent = {
  readonly name: string;
  readonly commandId: string;
  readonly mode: NativeInput["mode"];
  /** The names of the files that the user saw with it. */
  readonly files: readonly string[];
  readonly user: string;
  /** One for each time that a client tried. Empty while the first try runs, or when the client ended. */
  readonly outcomes: Array<SubmitOutcome["kind"]>;
  isTrying: boolean;
  /** How each try reached for Core. A page decides that anew for each. */
  readonly triedAs: Set<NativeInput["mode"]>;
  /** A page said that this message was not sent, although it was. */
  isMistaken: boolean;
};

/** What a user did that can end a message without an answer. */
export type Interruption = {
  readonly kind: "stop" | "removal" | "rewind" | "deletion";
  readonly threadId: string;
  readonly at: number;
  /** When the client had its answer. It stays undefined if the client ended first. */
  answeredAt: number | undefined;
  /** For a rewind, the first position that it takes away. */
  readonly from?: number;
  readonly inputId?: string;
};

/** Everything that the users did in one case. */
export class UserRecord {
  readonly sent = new Map<string, Sent>();
  readonly interruptions: Interruption[] = [];
  /** Texts that a user threw away or wrote over. */
  readonly dropped = new Set<string>();
  /** Texts in the field of a page that the user closed. The next page has to show them. */
  readonly left = new Map<string, string>();
  readonly #drafts = new Map<
    string,
    { names: Set<string>; pages: Set<string>; tabs: Set<string> }
  >();

  constructor(
    private readonly now: () => number,
    /** How long a conversation can rest before production deletes it. */
    readonly retentionMs: number | undefined,
  ) {}

  sends(
    name: string,
    commandId: string,
    mode: NativeInput["mode"],
    { files = [], user = OWNER }: Partial<Pick<Sent, "files" | "user">> = {},
  ): Sent {
    const progress = {
      outcomes: [],
      isTrying: false,
      isMistaken: false,
      triedAs: new Set<never>(),
    };
    const sent = { name, commandId, mode, files, user, ...progress };
    this.sent.set(commandId, sent);
    return sent;
  }

  tries({ commandId, mode }: Pick<NativeInput, "commandId" | "mode">): void {
    const sent = this.sent.get(commandId)!;
    sent.isTrying = true;
    sent.triedAs.add(mode);
  }

  hears(commandId: string, outcome: SubmitOutcome["kind"]): void {
    const sent = this.sent.get(commandId)!;
    sent.isTrying = false;
    sent.outcomes.push(outcome);
  }

  named(name: string): Sent | undefined {
    return [...this.sent.values()].find((sent) => sent.name === name);
  }

  /** A user of this tab writes a text into the field of a conversation, or empties it. */
  writes(page: Generation, threadId: string, name: string | undefined, isSent = false): void {
    const draft = this.#drafts.get(threadId) ?? {
      names: new Set(),
      pages: new Set(),
      tabs: new Set(),
    };
    this.#drafts.set(threadId, draft);
    draft.tabs.add(page.process);
    draft.pages.clear();
    draft.pages.add(page.id);
    for (const other of draft.names) if (other !== name || !isSent) this.dropped.add(other);
    draft.names.clear();
    if (name && !isSent) {
      this.dropped.delete(name);
      draft.names.add(name);
    }
  }

  /** With the end of the session, the browser forgets what is not in Core. */
  signsOut(isStored: (commandId: string) => boolean): void {
    for (const { names } of this.#drafts.values()) for (const name of names) this.dropped.add(name);
    for (const { name, commandId } of this.sent.values())
      if (!isStored(commandId)) this.dropped.add(name);
  }

  leaves(page: string): void {
    for (const [threadId, { names, pages }] of this.#drafts)
      if (pages.has(page)) for (const name of names) this.left.set(name, threadId);
  }

  /** Two tabs share the field of a conversation. The one that writes last wins. */
  isContended(threadId: string): boolean {
    return (this.#drafts.get(threadId)?.tabs.size ?? 0) > 1;
  }

  async interrupts<T>(
    interruption: Omit<Interruption, "at" | "answeredAt">,
    request: () => Promise<T>,
  ): Promise<T> {
    const recorded = { ...interruption, at: this.now(), answeredAt: undefined } as Interruption;
    this.interruptions.push(recorded);
    const reply = await request();
    recorded.answeredAt = this.now();
    return reply;
  }
}
