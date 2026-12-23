import type { LanguageModelMiddleware } from "ai";

type ModelPrompt = Parameters<
  NonNullable<LanguageModelMiddleware["transformParams"]>
>[0]["params"]["prompt"];
type ToolMessage = Extract<ModelPrompt[number], { role: "tool" }>;
type ToolResultPart = Extract<ToolMessage["content"][number], { type: "tool-result" }>;
type ToolContentPart = Extract<ToolResultPart["output"], { type: "content" }>["value"][number];
export type ToolFilePart = Extract<ToolContentPart, { type: "file" }>;

const INLINE_ONLY_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/pdf",
  "audio/mp3",
  "audio/mpeg",
  "audio/wav",
]);

function isFileOfKind(part: ToolFilePart, kind: "image" | "video"): boolean {
  if (part.data.type !== "data" && part.data.type !== "url") return false;
  return part.mediaType === kind || part.mediaType.startsWith(`${kind}/`);
}

export function isImageFile(part: ToolFilePart): boolean {
  return isFileOfKind(part, "image");
}

/** The adapter refuses the whole request for any other file in a user message. */
export function isOpenAICompatibleFile(part: ToolFilePart): boolean {
  if (isImageFile(part) || isFileOfKind(part, "video")) return true;
  return part.data.type === "data" && INLINE_ONLY_MEDIA_TYPES.has(part.mediaType);
}

/**
 * Chat completions take media only in user messages, and the adapters write the media of a tool
 * result as JSON text. The provider accepts nothing between the results of one step, so the media
 * follows after the last of them.
 */
export function moveToolMediaToUserMessages(
  prompt: ModelPrompt,
  accepts: (part: ToolFilePart) => boolean,
): ModelPrompt {
  const moved: ModelPrompt = [];
  let files: ToolFilePart[] = [];

  const extractFiles = (part: ToolMessage["content"][number]): ToolMessage["content"][number] => {
    if (part.type !== "tool-result" || part.output.type !== "content") return part;
    if (!part.output.value.some((item) => item.type === "file" && accepts(item))) return part;
    const value = part.output.value.map((item): ToolContentPart => {
      if (item.type !== "file" || !accepts(item)) return item;
      files.push(item);
      return { type: "text", text: `[File ${files.length} follows in the next user message.]` };
    });
    const texts = value.flatMap((item) => (item.type === "text" ? [item.text] : []));
    if (texts.length < value.length) return { ...part, output: { ...part.output, value } };
    return { ...part, output: { type: "text", value: texts.join("\n") } };
  };

  for (const [index, message] of prompt.entries()) {
    if (message.role !== "tool") {
      moved.push(message);
      continue;
    }
    moved.push({ ...message, content: message.content.map(extractFiles) });
    if (files.length === 0 || prompt[index + 1]?.role === "tool") continue;
    moved.push({
      role: "user",
      content: [
        { type: "text", text: "Files that the tool calls above returned:" },
        ...files.flatMap((file, position) => [
          { type: "text" as const, text: `File ${position + 1}:` },
          file,
        ]),
      ],
    });
    files = [];
  }
  return moved;
}
