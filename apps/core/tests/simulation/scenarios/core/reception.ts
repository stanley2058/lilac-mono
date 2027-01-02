import type { Generation } from "../../engine/simulation";
import type { LogEntry } from "../../models/logs";
import type { Check, CoreState, Message } from "./state";
import { TopicLog } from "./topic-log";

/** The events of the chat adapter, and the reader of them that makes requests. */
const TOPIC = "evt.adapter";
const ROUTER = /:router(?::|$)/u;

/** What stood between a message and Core when a user wrote it. */
export type Reception =
  /** Core was down, or it had no session with Discord yet. */
  | "away"
  /** Core ran, but Discord had forgotten its session, so that Core has to ask for the message. */
  | "session lost"
  | "open";

export type Arrival = {
  /** The ID of its newest entry in Redis. A router that stops publishes a message that it holds again. */
  entry?: string;
  /** The life of Core whose router took this entry for handled. */
  handledBy?: Generation;
  handledAt?: number;
  /** Backfill can report a drop again after the original listener has stopped. */
  givenUpBy?: Set<Generation>;
};

/** What the adapter logs of an event that the bus did not take. */
const UNPUBLISHED = "Discord event was dropped";

/** The connection over which Core publishes. */
const PUBLISHER = "redis";

/** What Core logs when it stops and nothing keeps a message for the next life. */
const LOGS_OF_LOSS: ReadonlySet<string> = new Set([
  "disconnecting before every Discord event was published",
  UNPUBLISHED,
  "Discord callback failed",
  "router stopped without a request for waiting messages",
]);

/** What Core logs when Discord does not let it read a channel for as long as it asks. */
const LOGS_OF_UNREAD_CHANNEL: ReadonlySet<string> = new Set([
  "could not read what no gateway session told of",
  "could not read a direct channel",
]);

/** As in production: how long the router collects a batch, and how long it asks a gate again that fails. */
const BATCH_MS = 3_000;
const GATE_MS = 30_000;

/** Call it once the message is written, as that can be the moment at which Discord forgets the session. */
export function receptionOf({ chat, core }: CoreState): Reception {
  if (!core?.alive) return "away";
  const session = chat.gateway.sessionOf(core);
  if (session === "lost") return "session lost";
  return session === "none" ? "away" : "open";
}

/** Follows each message through Redis to the router, so that a lost one is excused only by what has lost it. */
export function receptionChecks(state: CoreState): Check {
  const { simulation, redis, chat, arrivals, logs } = state;
  const names = new Map<string, string>();
  const handlers = new Map<string, Generation>();
  const log = new TopicLog(redis, TOPIC, ROUTER);
  let readLogs = 0;

  const noteGivenUp = ({ generation, message, context }: LogEntry): void => {
    if (!LOGS_OF_LOSS.has(message) || !state.stopping.has(generation)) return;
    const troubledUntil =
      message === UNPUBLISHED ? simulation.disturbedUntilOn(PUBLISHER) : state.troubledUntil;
    const ids = Array.isArray(context.messageIds) ? context.messageIds : [context.messageId];
    for (const name of ids.map((id) => chat.named(String(id)))) {
      const written = [...state.messages.values()].find(({ id }) => id === name);
      // Without a fault, a stop has the time that it needs.
      if (!written || troubledUntil < written.writtenAt) continue;
      const arrival = arrivals.get(name) ?? {};
      (arrival.givenUpBy ??= new Set()).add(generation);
      arrivals.set(name, arrival);
    }
  };

  return {
    check() {
      for (const { id, fields } of log.published()) {
        if (fields.type !== "evt.adapter.message.created") continue;
        const data = JSON.parse(fields.data!) as { json: { messageId: string } };
        const name = chat.named(data.json.messageId);
        names.set(id, name);
        // The log begins again when Redis has lost its newest entry.
        arrivals.set(name, { ...arrivals.get(name), entry: id, handledBy: handlers.get(id) });
      }
      for (const id of log.handled()) {
        if (!state.core || handlers.has(id)) continue;
        handlers.set(id, state.core);
        const arrival = arrivals.get(names.get(id) ?? "");
        if (arrival?.entry !== id) continue;
        arrival.handledBy = state.core;
        arrival.handledAt = simulation.now;
      }
      for (const entry of logs.slice(readLogs)) noteGivenUp(entry);
      readLogs = logs.length;
    },
  };
}

/**
 * Whether the router can still wait for more messages before it makes a request of this one. Another request can take
 * the rest of its batch along, and then the batch waits once more. Until then, a user who deletes it withdraws it. So does
 * one who deletes it before Core has heard of it.
 */
export function isWaitingForRequest(
  { simulation, chat, live, parameters, arrivals }: CoreState,
  { id, writtenAt }: Pick<Message, "id" | "writtenAt">,
): boolean {
  if (!chat.gateway.toldOf(id)) return true;
  const heardAt = Math.max(
    writtenAt,
    simulation.disturbedUntil,
    live?.generation.startedAt ?? 0,
    arrivals.get(id)?.handledAt ?? 0,
  );
  const waitMs = 2 * BATCH_MS + (parameters.gate === "on" ? GATE_MS : 0);
  return simulation.now <= heardAt + waitMs;
}

/** Whether a Redis without `appendfsync always` had the event of a message and lost it in a restart. */
function isLostByRedis({ redis }: CoreState, entry: string): boolean {
  if (redis.restarts === 0) return false;
  return !redis.streams.get(TOPIC)?.some(({ id }) => String(id) === entry);
}

/** Whether no life of Core could read a message that no session told of. */
function isOutOfReach({ chat, logs }: CoreState, message: Message): boolean {
  const { id, core, channel, writtenAt, sentAt } = message;
  if (!core?.alive || sentAt < (chat.readsSince.get(core) ?? Number.NEGATIVE_INFINITY)) return true;
  if (chat.server.get(id)?.deleted) return true;
  return logs.some(
    (entry) =>
      entry.generation === core &&
      entry.at >= writtenAt &&
      LOGS_OF_UNREAD_CHANNEL.has(entry.message) &&
      chat.named(String(entry.context.channelId)) === channel,
  );
}

/**
 * Whether the owner accepts that a message has no request and that its user hears nothing. These are all the ways:
 * no life of Core could read it, Redis has lost its event, or the life that had it in memory crashed, or stopped
 * under a fault and named it in its log.
 */
export function isDropped(state: CoreState, message: Message): boolean {
  const { chat, stopped } = state;
  const { entry, handledBy, givenUpBy } = state.arrivals.get(message.id) ?? {};
  const told = chat.gateway.toldOf(message.id);
  if (!told && entry === undefined && isOutOfReach(state, message)) return true;
  // Redis delivers it to the next router.
  if (entry !== undefined && !handledBy) return isLostByRedis(state, entry);
  const holder = handledBy ?? told ?? message.core;
  if (!holder || holder.alive) return false;
  return givenUpBy?.has(holder) === true || !stopped.has(holder);
}
