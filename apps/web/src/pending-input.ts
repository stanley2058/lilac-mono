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

/** An unconfirmed send repeats its payload, which has the IDs of its files. */
export function canRetryInput(entry: PendingInput): boolean {
  if (entry.state === "uncertain") return true;
  return entry.state === "rejected" && !entry.filesLost;
}

/** Whether the message stays on screen until its turn reaches the timeline. */
function awaitsTurn(entry: PendingInput, input: NativeInput, receipt: NativeInputReceipt): boolean {
  if (input.mode !== "prompt" || !receipt.turnId) return false;
  // Core can have received a restored send long ago. Only a queued one still gets its turn.
  if (entry.restored) return entry.restored.opensTurn && receipt.state === "queued";
  return !!entry.optimisticSlotIds;
}

export async function deliverPendingInput(
  entry: PendingInput,
  prepare: () => Promise<NativeInput | undefined>,
  submit: (input: NativeInput) => Promise<CommandOutcome>,
  update: (patch: Partial<PendingInput> | null) => void,
  editable: boolean,
): Promise<CommandOutcome | undefined> {
  if (!editable) {
    update({
      state: entry.state === "uncertain" ? "uncertain" : "rejected",
      error: "You no longer have permission to send to this conversation.",
    });
    return;
  }
  if (entry.state !== "preparing" || entry.error !== undefined)
    update({ state: "preparing", error: undefined });
  const retained = entry.state === "uncertain" ? entry.input : undefined;
  const input = retained ?? (await prepare());
  if (!input) return;
  update({ input });
  const outcome = await submit(input);
  switch (outcome.kind) {
    case "accepted":
      update(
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
      update({ state: "uncertain", error: UNCERTAIN_SEND_ERROR });
      return outcome;
    case "rejected":
      update({ input: undefined, state: "rejected", error: outcome.error.message });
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
