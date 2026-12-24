import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import type { ModelMessage } from "ai";

import { stripSurfaceMetadataLines } from "@stanley2058/lilac-surface-contracts/surface-metadata";

export function withBlankLineBetweenTextParts(params: {
  accumulatedText: string;
  delta: string;
  partChanged: boolean;
}): string {
  if (!params.partChanged) return params.delta;
  if (params.accumulatedText.length === 0) return params.delta;
  if (params.delta.length === 0) return params.delta;
  if (/^\s/u.test(params.delta)) return params.delta;
  const trailingWhitespace = params.accumulatedText.slice(params.accumulatedText.trimEnd().length);
  const lineEnds = trailingWhitespace.split("\n").length - 1;
  if (lineEnds >= 2) return params.delta;
  if (lineEnds === 1) return `\n${params.delta}`;
  return `\n\n${params.delta}`;
}

function stripLeadingDiscordAttributionHeader(text: string): string {
  // Historical attribution headers may have been echoed into assistant outputs and can poison later
  // generations. Strips them at the start of the text and after merged separators.
  return text.replace(/(^|\n)\[discord\s+[^\n\]]*message_id=[^\n\]]*\]\n?/gu, "$1");
}

export function normalizeAssistantContextText(text: string): string {
  return stripSurfaceMetadataLines(stripLeadingDiscordAttributionHeader(text)).trimEnd();
}

export function projectAssistantTextHistory(messages: readonly ModelMessage[]): ModelMessage[];
export function projectAssistantTextHistory(
  messages: readonly StoredMessageV1[],
): StoredMessageV1[];
export function projectAssistantTextHistory(
  messages: readonly (ModelMessage | StoredMessageV1)[],
): (ModelMessage | StoredMessageV1)[] {
  return messages.flatMap((message): (ModelMessage | StoredMessageV1)[] => {
    if (message.role === "tool") return [];
    if (message.role !== "assistant") return [message];
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter((part) => part.type === "text")
            .reduce(
              (accumulatedText, part) =>
                accumulatedText +
                withBlankLineBetweenTextParts({
                  accumulatedText,
                  delta: part.text,
                  partChanged: true,
                }),
              "",
            );
    const content = normalizeAssistantContextText(text);
    return content.length > 0 ? [{ role: "assistant", content }] : [];
  });
}
