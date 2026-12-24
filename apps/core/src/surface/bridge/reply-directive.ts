import {
  isPossibleMagicTokenPrefix,
  matchesMagicToken,
} from "@stanley2058/lilac-utils/magic-token";

export const NO_REPLY_TOKEN = "NO_REPLY";

export type ReplyDelivery = "reply" | "skip";

export function formatNoReplyDirective(): string {
  return NO_REPLY_TOKEN;
}

export function resolveReplyDeliveryFromFinalText(finalText: string): ReplyDelivery {
  return matchesMagicToken(finalText, NO_REPLY_TOKEN) ? "skip" : "reply";
}

export function isPossibleNoReplyPrefix(text: string): boolean {
  return isPossibleMagicTokenPrefix(text, NO_REPLY_TOKEN);
}
