import type { MockLanguageModelV4 } from "ai/test";
import { filesIn } from "./discord/cdn";

export type CallOptions = Parameters<MockLanguageModelV4["doStream"]>[0];
export type Prompt = CallOptions["prompt"];

export const HANDOFF = "[Conversation handoff]";
/** What a scenario calls a message: one of a channel, or one of the web client. */
const NAME = String.raw`channel-\d+\/message-\d+(?!\d)|ask-\w+`;
/** What else a user can ask for, right behind the rest of the instruction. */
const WISHES = new RegExp(
  String.raw`\b(${NAME})(?: uses the tool \d+ times)?((?:, (?:at length|with a file))*)`,
  "gu",
);
/** A long answer has this many paragraphs. Discord takes at most 4,096 characters in one embed. */
const LONG_PARAGRAPHS = 60;
export const INPUT = new RegExp(
  String.raw`\b(${NAME})(?![\w/])(?: uses the tool (\d+) times)?`,
  "gu",
);
/** Core can replace older messages with a text of a user that has their beginnings. The bot wrote these lines. */
export const EARLIER_ANSWER = /^- assistant: .*$/gmu;
export const RESULT = new RegExp(
  String.raw`\b((?:(?:${NAME})\/tool|(?:child|note|agent)-\d+\/step)-\d+\/\d+) is done`,
  "gu",
);
/** The line of a handoff for an earlier summary. It repeats the beginning of what that one had. */
export const QUOTED_SUMMARY = /^- user: <context-compaction>.*$/gmu;
/** All of what a user asks for with one message. */
export const REQUEST = new RegExp(
  String.raw`\b(?:${NAME})(?![\w/])(?: uses the tool \d+ times)?(?:, (?:at length|with a file))*`,
  "gu",
);
/** The messages of users that a text has, in its order. */
export function namesIn(text: string): readonly string[] {
  return [...text.matchAll(INPUT)].map((match) => match[1]!);
}

export type Wish = "at length" | "with a file";

/** What a user writes. The model follows it, and what it saw can be told from its answer. */
export function instruction(name: string, tools: number, wishes: readonly Wish[] = []): string {
  const work = tools > 0 ? `${name} uses the tool ${tools} times` : name;
  return [work, ...wishes].join(", ");
}

/** The file that the model sends for a message that asks for one. */
export function fileFor(name: string): string {
  return `for-${name.replace("/", "-")}.pdf`;
}

export function wishesIn(
  texts: readonly string[],
  answered: ReadonlySet<string>,
  wish: Wish,
): string[] {
  return texts
    .flatMap((text) => [...text.matchAll(WISHES)])
    .filter((match) => match[2]!.includes(wish) && !answered.has(match[1]!))
    .map((match) => match[1]!);
}

/** Whether the line is one of a long answer. */
export function isLong(line: string): boolean {
  return /^Paragraph \d+ on /u.test(line);
}

export function atLength(about: string): string {
  const paragraphs = Array.from(
    { length: LONG_PARAGRAPHS },
    (_, index) => `Paragraph ${index + 1} on ${about} ${"goes on and on ".repeat(8).trim()}.`,
  );
  return paragraphs.join("\n\n");
}

export function texts(prompt: Prompt): readonly string[] {
  return prompt.flatMap((message) => {
    if (message.role !== "user") return [];
    return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  });
}

export function toolResults(prompt: Prompt): readonly string[] {
  const outputs = prompt.flatMap((message) => {
    if (message.role !== "tool") return [];
    return message.content.flatMap((part) =>
      part.type === "tool-result" ? [JSON.stringify(part.output)] : [],
    );
  });
  const resultsIn = (text: string): readonly string[] =>
    [...text.matchAll(RESULT)].map((match) => match[1]!);
  const all = [...texts(prompt), ...outputs];
  const results = all.flatMap((text) => resultsIn(text.replace(QUOTED_SUMMARY, "")));
  const quoted = all.flatMap((text) => text.match(QUOTED_SUMMARY) ?? []).flatMap(resultsIn);
  return [...results, ...quoted.filter((result) => !results.includes(result))];
}

export function files(prompt: Prompt): readonly string[] {
  return prompt.flatMap((message) => {
    if (message.role !== "user") return [];
    return message.content.flatMap((part) =>
      part.type === "file" ? filesIn(contentOf(part)) : [],
    );
  });
}

type FilePart = Extract<
  Extract<Prompt[number], { role: "user" }>["content"][number],
  { type: "file" }
>;

function contentOf({ data }: FilePart): string {
  if (data.type !== "data") return "";
  return typeof data.data === "string" ? atob(data.data) : new TextDecoder().decode(data.data);
}

/** How many calls the model is told about that a restart has cut off. */
export function interruptedCalls(prompt: Prompt): number {
  return prompt.reduce((total, message) => {
    if (message.role !== "tool") return total;
    const cut = message.content.filter(
      (part) => part.type === "tool-result" && part.output.type === "error-text",
    );
    return total + cut.length;
  }, 0);
}

export function answersIn(prompt: Prompt): readonly string[] {
  const answers = prompt.flatMap((message) => {
    if (message.role !== "assistant") return [];
    return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  });
  const earlier = texts(prompt).flatMap((text) => text.match(EARLIER_ANSWER) ?? []);
  return [...answers, ...earlier];
}
