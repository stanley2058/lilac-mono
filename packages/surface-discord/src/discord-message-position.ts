import { parseRequestId } from "@stanley2058/lilac-surface-contracts/request-ids";
import { SnowflakeUtil } from "discord.js";

/** The time at which Discord got the message, which its ID holds. */
export function discordMessageTs(messageId: string): number | undefined {
  return /^\d{17,20}$/u.test(messageId) ? SnowflakeUtil.timestampFrom(messageId) : undefined;
}

export function compareSnowflakes(a: string, b: string): number {
  if (!/^\d+$/u.test(a) || !/^\d+$/u.test(b)) return a.localeCompare(b);
  const left = BigInt(a);
  const right = BigInt(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** The message with which the request began. A job wake counts with that of its job. */
export function requestOriginId(requestId: string, channelId: string): string | undefined {
  const parsed = parseRequestId(requestId);
  if (parsed?.kind === "queued") return requestOriginId(parsed.requestId, channelId);
  if (parsed?.kind !== "discord_message" || parsed.channelId !== channelId) return undefined;
  return parsed.messageId;
}

export function compareMessagePosition(
  a: { ts: number; messageId: string },
  b: { ts: number; messageId: string },
): number {
  if (a.ts !== b.ts) return a.ts - b.ts;
  return compareSnowflakes(a.messageId, b.messageId);
}
