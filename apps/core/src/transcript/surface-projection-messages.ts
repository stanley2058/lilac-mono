import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";

export function mergeProjectedSurfaceMessages(
  messages: readonly StoredMessageV1[],
): StoredMessageV1[] {
  if (messages.length <= 1) return [...messages];
  const role = messages[0]?.role;
  if (role === "assistant" && messages.every((message) => message.role === "assistant")) {
    const content = messages
      .map((message) =>
        typeof message.content === "string"
          ? message.content
          : message.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n\n"),
      )
      .filter(Boolean)
      .join("\n\n");
    return [{ role: "assistant", content }];
  }
  if (role !== "user" || !messages.every((message) => message.role === "user")) {
    return [...messages];
  }

  const multipart = messages.some((message) => typeof message.content !== "string");
  if (!multipart) {
    return [
      {
        role: "user",
        content: messages
          .map((message) => (typeof message.content === "string" ? message.content : ""))
          .join("\n\n"),
      },
    ];
  }

  const parts: Exclude<Extract<StoredMessageV1, { role: "user" }>["content"], string> = [];
  for (const [index, message] of messages.entries()) {
    if (index > 0) parts.push({ type: "text", text: "\n\n" });
    if (typeof message.content === "string") parts.push({ type: "text", text: message.content });
    else parts.push(...message.content);
  }
  return [{ role: "user", content: parts }];
}
