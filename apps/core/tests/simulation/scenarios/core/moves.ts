import type { Check, CoreState } from "./state";
import { TopicLog } from "./topic-log";

const TOPIC = "cmd.surface";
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
