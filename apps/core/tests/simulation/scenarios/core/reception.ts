import type { Generation } from "../../engine/simulation";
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
  /** The ID of its entry in Redis. */
  entry?: string;
  /** The life of Core whose router took the entry for handled. */
  handledBy?: Generation;
};

/** Call it once the message is written, as that can be the moment at which Discord forgets the session. */
export function receptionOf({ chat, core }: CoreState): Reception {
  if (!core?.alive) return "away";
  const session = chat.gateway.sessionOf(core);
  if (session === "lost") return "session lost";
  return session === "none" ? "away" : "open";
}

/** Follows each message through Redis to the router, so that a lost one is excused only by what has lost it. */
export function receptionChecks(state: CoreState): Check {
  const { redis, chat, arrivals } = state;
  const names = new Map<string, string>();
  const log = new TopicLog(redis, TOPIC, ROUTER);

  return {
    check() {
      for (const { id, fields } of log.published()) {
        if (fields.type !== "evt.adapter.message.created") continue;
        const data = JSON.parse(fields.data!) as { json: { messageId: string } };
        const name = chat.named(data.json.messageId);
        names.set(id, name);
        // The log begins again when Redis has lost its newest entry.
        if (arrivals.get(name)?.entry === id) continue;
        arrivals.set(name, { ...arrivals.get(name), entry: id });
      }
      for (const id of log.handled()) {
        const arrival = arrivals.get(names.get(id) ?? "");
        if (state.core && arrival?.entry === id) arrival.handledBy ??= state.core;
      }
    },
  };
}

/** Whether a Redis without `appendfsync always` had the event of a message and lost it in a restart. */
function isLostByRedis({ redis }: CoreState, entry: string): boolean {
  if (redis.restarts === 0) return false;
  return !redis.streams.get(TOPIC)?.some(({ id }) => String(id) === entry);
}

/** Whether a crash, a loss of Redis or an absence that the owner accepts has lost a message that no request has. */
export function isDropped(state: CoreState, message: Message): boolean {
  const { id, reception } = message;
  const { chat, stopping, stopped } = state;
  const { entry, handledBy } = state.arrivals.get(id) ?? {};
  const told = chat.gateway.toldOf(id);
  if (reception === "away" && !told) return true;
  // It was on its way when Core ended, or Core had not asked for it yet.
  if (!told && entry === undefined && !message.core?.alive) return true;
  // Its event was on a connection that ended, and nobody can read it any more.
  if (!told && entry === undefined && chat.server.get(id)?.deleted) return true;
  // Core asks for what a session that is over has not told it.
  const core = told ?? message.core;
  if (!core) return false;
  // A Core that stops while Redis is gone says in its log what it could not publish.
  if (chat.unheard.has(id) && stopping.has(core)) return true;
  if (entry === undefined) {
    // Only the memory of Core had it.
    return !core.alive && !stopped.has(core);
  }
  // Redis delivers it to the next router.
  if (!handledBy && isLostByRedis(state, entry)) return true;
  if (!handledBy) return false;
  return !handledBy.alive && !stopped.has(handledBy);
}
