import type { AuthoritativeHistory } from "../../models/native-history";

/**
 * Faults of the native surface and of the page that are not fixed. They end so many cases that they would hide
 * others, so a case excuses them. Remove one here with its fix.
 */
export const KNOWN_FAULTS: ReadonlySet<string> = new Set([
  // A message that steers a run ends without an answer when its request could not be stored, although the agent
  // has certainly not read it. One that the runner accepted too late becomes a message of its own.
  "failed-steer-is-dropped",
  // Output that a crashed Core left on its way to Redis can arrive after that of its successors. Core compares it
  // with the two newest starts of the output only. When neither has output yet, it takes the old one, and no
  // later start removes it from the answer.
  "old-output-stays-in-the-answer",
  // Two messages that steer a run miss its end together. The first becomes a message of its own and is handed
  // over. Then the second does, but the handing over still looks at what it read before. It takes the refusal of
  // the first request for the end of the message, and cancels it.
  "second-missed-steer-is-canceled",
  // A page stores a message before it sends it, and does not wait until the store has what it sends. When the
  // page ends in between, the next page says that the message was not sent.
  "sent-message-is-shown-as-unsent",
  // A page stores a message and empties the stored field in one transaction. When the disk is full, it makes the
  // same changes again later, and so deletes what the user wrote into the field in between.
  "message-stored-late-deletes-a-newer-draft",
  // Core announces a deletion only to the clients that are connected, and only for conversations that are in
  // the list. A page keeps the others that it opened before in its memory and in the browser. The same happens when
  // the owner stops sharing a conversation.
  "deletion-is-not-announced",
  // A client takes a deleted conversation out of the browser before it tells the page. What the user writes in
  // between is stored for a conversation that is gone, and nothing deletes it.
  "draft-outlives-its-conversation",
  // The end of a run is stored in two steps: first its message is completed, and then the conversation has no active
  // run any more. After a crash in between, nothing looks at the completed message again. The conversation keeps its
  // run for good, and every later message waits for the end of that.
  "completed-run-stays-active",
  // A message can go out while its file still uploads. When that upload ends without the whole file, no page tries
  // again: the one that sent the message has let go of the file, and a later one does not have it. The message and
  // all that come after it in the conversation wait until somebody takes it out of the queue.
  "abandoned-upload-holds-the-queue",
  // A message publishes its files when Core accepts it, and nothing takes that back. When a user removes the message
  // from the queue or stops the run before it, it never comes into the history, but its files are kept for good.
  "removed-message-keeps-its-files",
  // When a user stops a run or removes a message from the queue, Core cancels every upload of the conversation that
  // no message has yet and that is not complete. That includes the files that somebody is just adding in a field.
  // They fail, and trying them again fails too, until the user takes them away and adds them once more.
  "stop-cancels-the-files-in-a-field",
  // A steering message becomes a message of its own when its run ends without it. When its author may no longer write
  // in the conversation by then, Core cannot take it out of the turn, and tries that again every minute. All later
  // messages wait, also those of others. Only the author's right to write ends that.
  "steer-of-a-former-writer-holds-the-queue",
  // Core tells the storage to keep an uploaded file for good, and then notes where the file is. When the answer of the
  // storage is lost, or Core ends in between, nobody knows of the bytes any more and nothing deletes them.
  "unheard-adoption-keeps-the-file",
  // A page tells the others when its user begins to sign out, and again at the end. When it closes in between, the
  // others show "Signing out" for good, and their user cannot sign in before a reload.
  "closed-page-leaves-a-sign-out-open",
  // A page that starts after the end of its session looks for the user in the stored snapshot. When there is none,
  // because the disk was too full or another page has deleted it already, the page only asks to sign in. The drafts
  // and unsent messages stay in the browser.
  "start-without-a-snapshot-keeps-the-drafts",
  // A page that sends a message again decides anew whether it opens a turn or waits for the end of a run. When a run
  // began or ended in between, Core takes that for another message with the same ID, and refuses it. The page says
  // that the message was not sent, although Core has it.
  "resend-in-another-mode-is-refused",
  // Core asks the provider about a user, and says how long the answer counts from the time when it asked. When the
  // machine sleeps in between, that is over at once. Core refuses the request although the session goes on, and the
  // page signs out and deletes the drafts.
  "sleep-during-a-check-signs-out",
]);

/** Whether the conversation still has a run whose message is completed. */
export function isLeftActive(history: AuthoritativeHistory, threadId: string): boolean {
  if (history.blocked.has(threadId)) return true;
  if (!KNOWN_FAULTS.has("completed-run-stays-active")) return false;
  const { activeRunId } = history.thread(threadId);
  return (
    activeRunId !== undefined &&
    history.inputs.some(
      ({ requestId, completedAt }) => requestId === activeRunId && completedAt !== undefined,
    )
  );
}
