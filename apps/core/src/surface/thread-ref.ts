import { Result, TaggedError, type Result as ResultType } from "better-result";

import { parseDiscordMessageTarget } from "./discord/discord-relay";
import { nativeSessionId, nativeThreadId } from "./native/native-protocol";

const WORKFLOW_RUN_PREFIX = "wfrun:";
const NATIVE_PREFIX = "native:";
const DISCORD_PREFIX = "discord:";

/** What a ref names: a thread on a surface, or a workflow or subagent run. */
export type ThreadRef = {
  readonly kind: "native" | "discord" | "run";
  /**
   * The id without its surface prefix. A Discord reply thread keeps the full
   * `discord:<channelId>:<messageId>` form, which Discord thread control takes.
   */
  readonly id: string;
  /** The message or item the ref points at inside the target. */
  readonly itemId?: string;
};

class ThreadRefInvalid extends TaggedError("ThreadRefInvalid")<{
  readonly message: string;
}> {}

function invalidRef(message: string) {
  return Result.err(new ThreadRefInvalid({ message }));
}

function discordRef(target: string): ResultType<ThreadRef, ThreadRefInvalid> {
  if (parseDiscordMessageTarget(target)) return Result.ok({ kind: "discord", id: target });
  const id = target.slice(DISCORD_PREFIX.length);
  if (id.includes(":"))
    return invalidRef(
      `'${target}' is not a Discord ref; use discord:<channelId> or discord:<channelId>:<messageId>`,
    );
  return Result.ok({ kind: "discord", id });
}

function nativeRef(target: string): ResultType<ThreadRef, ThreadRefInvalid> {
  const id = nativeThreadId(target);
  if (id.includes(":"))
    return invalidRef(`'${target}' is not a native ref; use native:<threadId>#<messageId>`);
  return Result.ok({ kind: "native", id });
}

/**
 * Parses `native:<threadId>`, `discord:<channelId or alias>`, `discord:<channelId>:<messageId>`,
 * or `wfrun:<id>`, each with an optional `#<itemId>` position.
 */
export function parseThreadRef(ref: string): ResultType<ThreadRef, ThreadRefInvalid> {
  // Channel mentions and aliases carry their own `#`, which is not a position.
  const normalized = ref.trim().replace(/^discord:(?:<#(\d+)>|#)/u, "discord:$1");
  const separator = normalized.indexOf("#");
  const target = separator < 0 ? normalized : normalized.slice(0, separator);
  const itemId = separator < 0 ? undefined : normalized.slice(separator + 1);
  if (itemId === "") return invalidRef(`'${ref}' names no message after #`);
  const position = itemId === undefined ? {} : { itemId };
  switch (true) {
    case target === NATIVE_PREFIX || target === DISCORD_PREFIX || target === WORKFLOW_RUN_PREFIX:
      return invalidRef(`'${ref}' names no target`);
    case target.startsWith(WORKFLOW_RUN_PREFIX):
      return Result.ok({ kind: "run", id: target, ...position });
    case target.startsWith(NATIVE_PREFIX):
      return nativeRef(target).map((parsed) => ({ ...parsed, ...position }));
    case target.startsWith(DISCORD_PREFIX):
      return discordRef(target).map((parsed) => ({ ...parsed, ...position }));
  }
  return invalidRef(`'${ref}' is not a ref; it must start with native:, discord:, or wfrun:`);
}

/** The ref of a thread, given the id its surface uses. */
export function formatThreadRef(
  client: "native" | "discord",
  id: string,
  messageId?: string,
): string {
  const discordTarget = id.startsWith(DISCORD_PREFIX) ? id : `${DISCORD_PREFIX}${id}`;
  const target = client === "native" ? nativeSessionId(nativeThreadId(id)) : discordTarget;
  return messageId === undefined ? target : `${target}#${messageId}`;
}
