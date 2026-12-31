import type { Generation } from "../../engine/simulation";
import type { SimulatedRedis } from "../../models/redis";
import {
  isCrowdedOut,
  isHeldBack,
  isHiddenByReply,
  isInFailedBatch,
  KNOWN_FAULTS,
} from "./known-faults";
import type { Check, CoreState, Message } from "./state";
import { TopicLog } from "./topic-log";

/** The events of the chat adapter, and the reader of them that makes requests. */
const TOPIC = "evt.adapter";
const REQUESTS = "cmd.request";
const ROUTER = /:router(?::|$)/u;
const RUNNER = /:agent-runner(?::|$)/u;

/** What stood between a message and Core when a user wrote it. */
export type Reception =
  /** Core was down, or it had no session with Discord yet. */
  | "away"
  /** Core ran, but Discord had forgotten its session, so that nobody tells Core of the message. */
  | "session lost"
  | "open";

export type Arrival = {
  /** The ID of its entry in Redis. */
  entry?: string;
  /** Redis had no router to keep it for. */
  isEarly?: boolean;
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
        arrivals.set(name, { ...arrivals.get(name), entry: id, isEarly: false });
      }
      if (!redis.groups(TOPIC).some((group) => ROUTER.test(group))) {
        for (const arrival of arrivals.values()) if (!arrival.handledBy) arrival.isEarly = true;
      }
      for (const id of log.handled()) {
        const arrival = arrivals.get(names.get(id) ?? "");
        if (state.core && arrival?.entry === id) arrival.handledBy ??= state.core;
      }
    },
  };
}

/** Finds the entries of requests that nobody ever reads, because Redis got them before it knew of the runner. */
export class EarlyRequests {
  readonly #entries = new Set<string>();
  readonly #log: TopicLog;

  constructor(private readonly redis: SimulatedRedis) {
    this.#log = new TopicLog(redis, REQUESTS, RUNNER);
  }

  /** Call it after each event, because Core records an entry only later. */
  look(): void {
    if (!KNOWN_FAULTS.has("first-subscription-starts-late")) return;
    if (this.redis.groups(REQUESTS).some((group) => RUNNER.test(group))) return;
    for (const { id } of this.#log.published()) this.#entries.add(id);
  }

  has(entry: string): boolean {
    return this.#entries.has(entry);
  }
}

/** Whether Redis had the event of a message and lost it in a restart. */
function isLostByRedis({ redis }: CoreState, entry: string): boolean {
  if (redis.restarts === 0) return false;
  return !redis.streams.get(TOPIC)?.some(({ id }) => String(id) === entry);
}

/** Whether the router has set the event of a message aside for an operator. */
function isParked({ redis }: CoreState, entry: string): boolean {
  const group = redis.groups(TOPIC).find((name) => ROUTER.test(name));
  if (group === undefined) return false;
  return redis
    .pending(TOPIC, group)
    .some(({ id, state }) => id === entry && state === "parked-manual");
}

/** Whether a known fault, a crash or an absence that the owner accepts has lost a message that no request has. */
export function isDropped(state: CoreState, message: Message): boolean {
  const { id, reception } = message;
  const { chat, stopping, stopped } = state;
  const core = chat.gateway.toldOf(id);
  if (reception === "session lost") return KNOWN_FAULTS.has("message-in-lost-session-is-dropped");
  if (reception === "away" && !core) return true;
  // It was on its way when Core ended.
  if (!core && !message.core?.alive) return true;
  if (!core)
    return KNOWN_FAULTS.has("message-in-lost-session-is-dropped") && chat.gateway.hasLost(id);
  // A Core that stops while Redis is gone says in its log what it could not publish.
  if (chat.unheard.has(id) && stopping.has(core)) return true;
  const { entry, isEarly, handledBy } = state.arrivals.get(id) ?? {};
  if (entry === undefined) {
    // Only the memory of Core had it.
    if (!core.alive && !stopped.has(core)) return true;
    return stopping.has(core) && KNOWN_FAULTS.has("stopping-core-hears-nothing");
  }
  if (chat.givenUp.has(entry)) return KNOWN_FAULTS.has("message-is-given-up-in-an-outage");
  // Redis delivers it to the next router.
  if (!handledBy && isLostByRedis(state, entry))
    return KNOWN_FAULTS.has("message-lost-by-redis-is-forgotten");
  if (!handledBy && isParked(state, entry)) return KNOWN_FAULTS.has("failed-message-is-parked");
  if (!handledBy) return isEarly === true && KNOWN_FAULTS.has("first-subscription-starts-late");
  if (!handledBy.alive && !stopped.has(handledBy)) return true;
  return (
    isHeldBack(state, message) ||
    isInFailedBatch(state, message) ||
    isCrowdedOut(state, message) ||
    isHiddenByReply(state, message)
  );
}
