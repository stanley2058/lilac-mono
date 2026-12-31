import type { NativeThread, TurnSlot } from "@stanley2058/lilac-client-protocol";
import type { ClientSession } from "../../models/native-client";
import { findDifference } from "../../models/native-history";
import type { Checkpoint, ClientThread } from "../../native-production";
import type { Deletions } from "./deletions";
import { kindOf, type Scene } from "./scene";

export type ReadyTurn = Extract<TurnSlot, { kind: "ready" }>;

export function readyTurns(thread: ClientThread | undefined): ReadyTurn[] {
  return (thread?.slotIds ?? [])
    .map((id) => thread!.get(id))
    .filter((slot): slot is ReadyTurn => slot?.kind === "ready");
}

/** The slots that stand for more than they show: a range of turns, or a turn with more messages. */
export function unread(thread: ClientThread | undefined): TurnSlot[] {
  return (thread?.slotIds ?? [])
    .map((id) => thread!.get(id)!)
    .filter((slot) => slot.kind !== "ready" || slot.partsCursor !== undefined);
}

function isBefore(a: Checkpoint, b: Checkpoint): boolean {
  if (a.historyGeneration !== b.historyGeneration) return a.historyGeneration < b.historyGeneration;
  return a.projectionRevision < b.projectionRevision;
}

type Seen = { checkpoint: Checkpoint; slots: readonly (TurnSlot | undefined)[] };

/** Compares what the clients show with the history, at every moment. */
export class ViewChecks {
  readonly #seen = new WeakMap<ClientThread, Seen>();

  constructor(private readonly scene: Scene) {}

  check(): void {
    for (const session of this.scene.live)
      for (const [threadId, view] of session.threads()) this.#inspect(session, threadId, view);
  }

  #inspect(session: ClientSession, threadId: string, view: ClientThread): void {
    const { checkpoint } = view;
    if (!checkpoint) return;
    const { simulation, history, suffix } = this.scene;
    const before = this.#seen.get(view);
    const slots = view.slotIds.map((id) => view.get(id));
    if (
      before?.checkpoint === checkpoint &&
      before.slots.length === slots.length &&
      slots.every((slot, index) => slot === before.slots[index])
    )
      return;
    this.#seen.set(view, { checkpoint, slots });
    const { historyGeneration, projectionRevision } = checkpoint;
    const where = `${session.generation.id} shows ${this.scene.nameOf(threadId)} at generation ${historyGeneration} revision ${projectionRevision}`;
    if (before && isBefore(checkpoint, before.checkpoint)) {
      simulation.violation({
        invariant: "a-client-never-goes-back",
        operation: `update of a ${kindOf(session)}${suffix}`,
        detail: `${where}, after revision ${before.checkpoint.projectionRevision} of generation ${before.checkpoint.historyGeneration}`,
      });
    }
    for (const slot of readyTurns(view)) {
      const without = history.discarded.get(slot.turnId);
      if (without === undefined || historyGeneration < without) continue;
      simulation.violation({
        invariant: "discarded-history-stays-discarded",
        operation: `view of a ${kindOf(session)}${suffix}`,
        detail: `${where}, with turn ${slot.position} that a rewind removed in generation ${without}`,
      });
    }
    const expected = history.at(threadId, historyGeneration, projectionRevision);
    const difference = expected && findDifference(view, expected);
    if (!difference) return;
    simulation.violation({
      invariant: "one-checkpoint-has-one-content",
      operation: `view of a ${kindOf(session)}${suffix}`,
      detail: `${where}, but ${difference}`,
    });
  }
}

/** When nothing changes any more, the list of a client has every conversation as the database has it. */
export function compareList(
  scene: Scene,
  session: ClientSession,
  deletions: Deletions,
): string | undefined {
  const { history } = scene;
  const { user } = session;
  const isHidden = (id: string) => scene.sharing?.canRead(user, id) === false;
  const threads = session.list?.threads ?? [];
  for (const thread of threads) {
    const stored = history.threads.get(thread.id);
    if (stored?.deleted && deletions.isExcused(session, thread.id)) continue;
    if (!stored || stored.deleted) return `still lists the deleted ${scene.nameOf(thread.id)}`;
    if (isHidden(thread.id) && !scene.sharing!.isExcused(session, thread.id))
      return `still lists ${scene.nameOf(thread.id)}, which is not shared`;
    const difference = compareThread(thread, stored, history.hasEndlessTurn(thread.id));
    if (difference) return `shows ${difference} for ${scene.nameOf(thread.id)}`;
  }
  const listed = new Set(threads.map(({ id }) => id));
  const settled = history.settled(user);
  for (const { id, kind, archived, deleted } of history.threads.values()) {
    if (kind === "dm" || archived || deleted || settled.has(id) || listed.has(id)) continue;
    if (isHidden(id)) continue;
    return `does not list ${scene.nameOf(id)}`;
  }
  return undefined;
}

function compareThread(
  shown: NativeThread,
  stored: { title: string; archived: boolean; activeRunId?: string },
  hasEndlessTurn: boolean,
): string | undefined {
  if (shown.title !== stored.title) return `the title ${shown.title} instead of ${stored.title}`;
  if (shown.archived !== stored.archived) return `archived ${shown.archived}`;
  if (shown.activeRunId !== stored.activeRunId)
    return `the run ${shown.activeRunId} instead of ${stored.activeRunId}`;
  const works = shown.displayStatus === "working";
  if (works === (stored.activeRunId !== undefined) || (works && hasEndlessTurn)) return undefined;
  return `the status ${shown.displayStatus}`;
}

/** A conversation that is gone, or no longer shared, stays in the memory of no page. */
export function findDeletedView(
  scene: Scene,
  session: ClientSession,
  deletions: Deletions,
): string | undefined {
  for (const [threadId, view] of session.threads()) {
    const thread = scene.history.threads.get(threadId);
    if (!view.checkpoint || !thread) continue;
    if (thread.deleted && !deletions.isExcused(session, threadId))
      return `still has the deleted ${scene.nameOf(threadId)}`;
    const isHidden = !thread.deleted && scene.sharing?.canRead(session.user, threadId) === false;
    if (isHidden && !scene.sharing!.isExcused(session, threadId))
      return `still has ${scene.nameOf(threadId)}, which is not shared`;
  }
  return undefined;
}
