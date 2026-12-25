import { simulateReadableStream, type MockLanguageModelV4 } from "ai/test";

export type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer PART>
    ? PART
    : never;

export function usage(inputTokens = 0, cacheRead = 0) {
  return {
    inputTokens: {
      total: inputTokens,
      noCache: inputTokens - cacheRead,
      cacheRead,
      cacheWrite: 0,
    },
    outputTokens: { total: 0, text: 0, reasoning: 0 },
  };
}

export function finish(
  reason: "stop" | "length" | "tool-calls",
  stepUsage: ReturnType<typeof usage> = usage(),
): StreamPart {
  return { type: "finish", finishReason: { unified: reason, raw: reason }, usage: stepUsage };
}

export function textParts(id: string, text: string): StreamPart[] {
  return [
    { type: "text-start", id },
    { type: "text-delta", id, delta: text },
    { type: "text-end", id },
  ];
}

export function toolCallPart(toolCallId: string, toolName: string, input = "{}"): StreamPart {
  return { type: "tool-call", toolCallId, toolName, input };
}

export function streamOf(...chunks: StreamPart[]) {
  return { stream: simulateReadableStream({ chunks }) };
}

export function textStream(id: string, text: string) {
  return streamOf(...textParts(id, text), finish("stop"));
}

export function toolCallStream(toolCallId: string, toolName: string) {
  return streamOf(toolCallPart(toolCallId, toolName), finish("tool-calls"));
}

export function done() {
  return textStream("text", "done");
}

export function collectMetadata(
  value: unknown,
  found = { keys: new Set<string>(), kinds: new Set<string>() },
) {
  if (Array.isArray(value)) {
    for (const item of value) collectMetadata(item, found);
    return found;
  }
  if (typeof value !== "object" || value === null) return found;
  const record = value as Record<string, unknown>;
  if (record.type === "custom" && typeof record.kind === "string") found.kinds.add(record.kind);
  const options = record.providerOptions;
  if (typeof options === "object" && options !== null)
    for (const [name, namespace] of Object.entries(options))
      for (const key of Object.keys(namespace ?? {})) found.keys.add(`${name}.${key}`);
  for (const child of Object.values(record)) collectMetadata(child, found);
  return found;
}
