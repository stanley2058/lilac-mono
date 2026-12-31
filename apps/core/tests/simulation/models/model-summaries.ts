import {
  isLong,
  namesIn,
  QUOTED_SUMMARY,
  REQUEST,
  RESULT,
  type CallOptions,
  type Prompt,
} from "./model-prompt";
import type { Exchange } from "./model-stream";

/** `SUMMARY_SYSTEM` in packages/agent/auto-compaction.ts begins with it. */
const SYSTEM = "You are an anchored context summarization assistant";
/** Core puts this before a summary that stands for the messages before it. */
const COMPACTED = "<context-compaction>\n";
const TRANSCRIPT = /<(conversation-history|new-transcript)>\n([\s\S]*)\n<\/\1>/u;
const PREVIOUS = /<previous-summary>\n([\s\S]*?)\n<\/previous-summary>/u;
/** What a handoff has of a summary. */
const SHORTENED = /^- user: <context-compaction>/u;
const SPEAKER = /^(USER|ASSISTANT|TOOL|GENERATED CONTEXT):$/u;
const SUMMARY_LINE = /^- (?:user|assistant|tool): .*$/gmu;
const CHARACTERS_PER_TOKEN = 4;

/** A request of Core for a summary of the older part of a conversation. */
export type SummaryCall = Exchange & {
  /** What it is a summary of. */
  readonly transcript: string;
  /** What Core has summarized before and hands on. */
  readonly previous: string | undefined;
  readonly text: string;
};

export function isSummaryRequest(prompt: Prompt): boolean {
  const [first] = prompt;
  return first?.role === "system" && first.content.startsWith(SYSTEM);
}

export function isSummary(text: string): boolean {
  return text.startsWith(COMPACTED);
}

/** What stands in a line of the transcript that a later prompt still needs. */
function keep(speaker: string, line: string): readonly string[] {
  // A summary is shorter than what it is of, so it has no long texts.
  if (speaker === "ASSISTANT" && isLong(line)) return [];
  if (speaker === "ASSISTANT" && namesIn(line).length > 0) return [`- assistant: ${line}`];
  const results = [...line.matchAll(RESULT)].map(([result]) => `- tool: ${result}`);
  if (speaker === "TOOL") return results;
  const earlier = (line.match(SUMMARY_LINE) ?? []).filter((said) => !results.includes(said));
  if (earlier.length > 0) return earlier;
  return [...[...line.matchAll(REQUEST)].map(([request]) => `- user: ${request}`), ...results];
}

/** A summary that forgets nothing. So whatever is missing in a later prompt, Core has lost. */
export function summarize(prompt: Prompt): Pick<SummaryCall, "transcript" | "previous" | "text"> {
  const request = prompt
    .flatMap((message) => (message.role === "user" ? message.content : []))
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
  const transcript = TRANSCRIPT.exec(request)?.[2] ?? "";
  const previous = PREVIOUS.exec(request)?.[1];
  let speaker = "USER";
  const kept = transcript
    .replaceAll("\\n", "\n")
    .split("\n")
    .flatMap((line) => {
      const next = SPEAKER.exec(line)?.[1];
      if (next) speaker = next;
      return next ? [] : keep(speaker, line);
    });
  const lines = [...(previous?.match(SUMMARY_LINE) ?? []), ...kept];
  const text = [...new Set(lines)].join("\n");
  return { transcript, previous, text: text || "- (none)" };
}

/** Whether one of the texts still has the message as its user wrote it. */
export function isInFull(texts: readonly string[], name: string): boolean {
  return texts.some((text) => !isSummary(text) && namesIn(text).includes(name));
}

/** Whether a text has only the beginning of a summary, so that nobody can say what it leaves out. */
export function hasCutSummary(texts: readonly string[]): boolean {
  return texts.some((text) => text.split("\n").some((line) => SHORTENED.test(line)));
}

/** The lines that stand for older messages, of a summary or of the beginnings that a handoff has of one. */
function isAboutThePast(text: string, line: string): boolean {
  return isSummary(text) ? line.startsWith("- user: ") : SHORTENED.test(line);
}

/**
 * The texts of a prompt, without the older messages that they have more than once. A summary can name a message
 * that the prompt still has in full, and so can the beginning of a summary.
 */
export function withoutRepetition(texts: readonly string[]): readonly string[] {
  const linesOf = (text: string): readonly string[] => text.split("\n");
  const known = new Set(
    texts.flatMap((text) =>
      linesOf(text)
        .filter((line) => !isAboutThePast(text, line))
        .flatMap((line) => (isSummary(text) ? [] : namesIn(line))),
    ),
  );
  return texts.map((text) =>
    linesOf(text)
      .flatMap((line) => {
        if (!isAboutThePast(text, line)) return [line];
        const names = namesIn(line).filter((name) => !known.has(name));
        for (const name of names) known.add(name);
        // The request itself says what to do, as long as it has its own line.
        if (isSummary(text) && !line.match(QUOTED_SUMMARY)) return names.length > 0 ? [line] : [];
        return [...new Set(names)];
      })
      .join("\n"),
  );
}

/** The messages that only the beginning of a summary still names. They are history, so nobody has to answer them. */
export function namesOfThePast(texts: readonly string[]): readonly string[] {
  const lines = texts.flatMap((text) => text.split("\n"));
  const current = new Set(lines.filter((line) => !SHORTENED.test(line)).flatMap(namesIn));
  return lines
    .filter((line) => SHORTENED.test(line))
    .flatMap(namesIn)
    .filter((name) => !current.has(name));
}

/** What a text adds to a prompt. */
export function textTokens(text: string): number {
  return Math.ceil(JSON.stringify(text).length / CHARACTERS_PER_TOKEN);
}

/** About as many as a provider counts, with the definitions of the tools. */
export function tokensOf({ prompt, tools = [] }: CallOptions): number {
  const characters = JSON.stringify(prompt).length + JSON.stringify(tools).length;
  return Math.ceil(characters / CHARACTERS_PER_TOKEN);
}
