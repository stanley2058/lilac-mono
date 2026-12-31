import type { CommandOutcome } from "@stanley2058/lilac-client";
import type { NativeInput, NativeInputReceipt } from "@stanley2058/lilac-client-protocol";
import type { ComposerSubmission } from "./types";

export type PendingInput = {
  commandId: string;
  text: string;
  /** When the person sent it, so the optimistic turn groups and times like the confirmed one. */
  createdAt: number;
  submission: ComposerSubmission;
  input?: NativeInput;
  error?: string;
  optimisticSlotIds?: readonly string[];
  receipt?: NativeInputReceipt;
  /** The question this answered closed first, so a retry sends a regular message. */
  questionClosed?: boolean;
  /**
   * An earlier page made this send. Its turn can already be in the timeline, so a retry shows in the
   * row and not as a new turn.
   */
  restored?: { opensTurn: boolean };
  /** Files that were not fully uploaded went with an earlier page. */
  filesLost?: boolean;
  state: "preparing" | "uncertain" | "rejected" | "accepted";
};

export const UNCERTAIN_SEND_ERROR = "Send not confirmed. Retry safely when connected.";
export const UNSENT_ERROR = "This message was not sent.";
export const LOST_FILES_ERROR =
  "A file did not finish uploading. Copy the text and attach the file again.";

export function opensTurn(entry: PendingInput): boolean {
  return entry.restored?.opensTurn ?? !!entry.optimisticSlotIds;
}

/** What a try that did not reach Core leaves of the entry. An earlier one can have reached it. */
export function notSent(entry: PendingInput, error: string): Partial<PendingInput> {
  return { state: entry.state === "uncertain" ? "uncertain" : "rejected", error };
}

/** An unconfirmed send repeats its payload, which has the IDs of its files. */
export function canRetryInput(entry: PendingInput): boolean {
  if (entry.state === "uncertain" && entry.input) return true;
  return (entry.state === "uncertain" || entry.state === "rejected") && !entry.filesLost;
}

/** Whether the message stays on screen until its turn reaches the timeline. */
function awaitsTurn(entry: PendingInput, input: NativeInput, receipt: NativeInputReceipt): boolean {
  if (input.mode !== "prompt" || !receipt.turnId) return false;
  // Core can have received a restored send long ago. Only a queued one still gets its turn.
  if (entry.restored) return entry.restored.opensTurn && receipt.state === "queued";
  return !!entry.optimisticSlotIds;
}

/** A browser database can hang, and must not hold a message back. */
const STORE_LIMIT_MS = 2_000;

/** Waits until the browser has what goes out, so that a later page never takes it for unsent. */
export async function storedOrLate(stored: Promise<void> | void): Promise<void> {
  if (!stored) return;
  const late = Promise.withResolvers<void>();
  const timer = setTimeout(late.resolve, STORE_LIMIT_MS);
  await Promise.race([stored, late.promise]);
  clearTimeout(timer);
}

export async function deliverPendingInput(
  entry: PendingInput,
  prepare: () => Promise<NativeInput | undefined>,
  submit: (input: NativeInput) => Promise<CommandOutcome>,
  /** Returns when the browser has stored the change. */
  update: (patch: Partial<PendingInput> | null) => Promise<void> | void,
  editable: boolean,
): Promise<CommandOutcome | undefined> {
  if (!editable) {
    void update(notSent(entry, "You no longer have permission to send to this conversation."));
    return;
  }
  if (entry.state !== "preparing" || entry.error !== undefined)
    void update({ state: "preparing", error: undefined });
  const retained = entry.state === "uncertain" ? entry.input : undefined;
  const input = retained ?? (await prepare());
  if (!input) return;
  await storedOrLate(update({ input }));
  const outcome = await submit(input);
  switch (outcome.kind) {
    case "accepted":
      void update(
        awaitsTurn(entry, input, outcome.receipt)
          ? {
              state: "accepted",
              receipt: outcome.receipt,
              restored: undefined,
              optimisticSlotIds: entry.optimisticSlotIds ?? [],
            }
          : null,
      );
      return outcome;
    case "uncertain":
      void update({ state: "uncertain", error: UNCERTAIN_SEND_ERROR });
      return outcome;
    case "rejected":
      void update({ input: undefined, state: "rejected", error: outcome.error.message });
      return outcome;
  }
}

/** `null` drops the thread's entries. */
export function patchPendingInputs(
  inputs: ReadonlyMap<string, PendingInput[]>,
  threadId: string,
  update: ((entries: PendingInput[]) => PendingInput[]) | null,
): Map<string, PendingInput[]> {
  const changed = new Map(inputs);
  if (update) changed.set(threadId, update(changed.get(threadId) ?? []));
  else changed.delete(threadId);
  return changed;
}
