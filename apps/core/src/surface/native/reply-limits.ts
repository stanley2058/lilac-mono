import { createLogger } from "@stanley2058/lilac-utils";

const logger = createLogger({ module: "surface:native:reply-limits" });

/** Clients get no part of a reply that breaks a limit of its contract, so a longer list is cut. */
export function cutReplyList<T>(reply: string, items: T[], limit: number): T[] {
  if (items.length <= limit) return items;
  logger.warn("native reply list cut to the limit of its contract", {
    reply,
    count: items.length,
    limit,
  });
  return items.slice(0, limit);
}
