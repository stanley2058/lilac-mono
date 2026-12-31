import type { Check, CoreState } from "./state";
import { TopicLog } from "./topic-log";

const TOPIC = "cmd.surface";
const REQUESTS = "evt.request";
const RELAY = /:relay(?::|$)/u;

/**
 * Notes the requests whose answers Core moves below a new message. The router asks for that before it makes the message
 * join the request. When Core ends in between, the message can get a request of its own, but the answer moves all the same.
 */
export function moveChecks({ redis, chat, moved }: CoreState): Check {
  const log = new TopicLog(redis, TOPIC, RELAY);
  return {
    check() {
      for (const { fields } of log.published())
        if (fields.type === "cmd.surface.output.reanchor") moved.add(chat.named(fields.key!));
    },
  };
}

/** Notes who begins to relay which answer. It has the start of the answer then, and no other life of Core gets that again. */
export function relayChecks(state: CoreState): Check {
  const { redis, chat, relayed } = state;
  const log = new TopicLog(redis, REQUESTS, RELAY);
  /** By entry that starts an answer, its request. */
  const starts = new Map<string, string>();
  return {
    check() {
      for (const { id, fields } of log.published()) {
        if (fields.type !== "evt.request.reply") continue;
        const requestId = chat.named(fields.key!);
        starts.set(id, requestId);
        // A run that begins again starts its answer again, and that has no relay yet.
        relayed.delete(requestId);
      }
      for (const id of log.handled()) {
        const requestId = starts.get(id);
        if (requestId !== undefined && state.core) relayed.set(requestId, state.core);
      }
    },
  };
}
