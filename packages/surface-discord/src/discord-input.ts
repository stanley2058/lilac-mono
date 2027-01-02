import { isGeneratedMessage } from "@stanley2058/lilac-agent";
import type { BusMessageV2, StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import {
  parseSurfaceMetadataLine,
  stripLeadingSurfaceMetadataLine,
  SURFACE_METADATA_OPEN_TAG,
} from "@stanley2058/lilac-surface-contracts/surface-metadata";

import { compareSnowflakes } from "./discord-message-position";
import { stripRoutingDirectives } from "./discord-request-router/common";

type UserMessage = Extract<StoredMessageV1, { readonly role: "user" }>;
type UserPart = Exclude<UserMessage["content"], string>[number];
type InputSection = { readonly messageId: string | undefined; readonly parts: UserPart[] };

const SECTION_SEPARATOR = "\n\n";

function discordMessageIdOf(text: string): string | undefined {
  const meta = parseSurfaceMetadataLine(text)?.meta;
  return meta?.platform === "discord" && typeof meta.message_id === "string"
    ? meta.message_id
    : undefined;
}

/** Text of users cannot have the tag, because it is escaped there. */
function splitSections(text: string): string[] {
  return text
    .split(`${SECTION_SEPARATOR}${SURFACE_METADATA_OPEN_TAG}`)
    .map((section, index) => (index === 0 ? section : `${SURFACE_METADATA_OPEN_TAG}${section}`));
}

/** One user message can hold several Discord messages, each with its metadata line first. */
function splitInput(message: UserMessage): InputSection[] {
  const parts: readonly UserPart[] =
    typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : message.content;
  const sections: InputSection[] = [];
  for (const part of parts) {
    if (part.type === "text" && part.text === SECTION_SEPARATOR) continue;
    if (part.type !== "text" || discordMessageIdOf(part.text) === undefined) {
      const current = sections.at(-1);
      if (current) current.parts.push(part);
      else sections.push({ messageId: undefined, parts: [part] });
      continue;
    }
    for (const text of splitSections(part.text)) {
      sections.push({ messageId: discordMessageIdOf(text), parts: [{ ...part, text }] });
    }
  }
  return sections;
}

/** Routing takes directives out of the input of a request, and history shows them. */
function asRouted(section: InputSection, botNames: readonly string[]): InputSection {
  const [first, ...rest] = section.parts;
  if (first?.type !== "text") return section;
  const bodyAt = first.text.indexOf("\n") + 1;
  const body = first.text.slice(bodyAt);
  const strip = bodyAt > 0 ? stripRoutingDirectives(body, botNames) : undefined;
  if (!strip) return section;
  const text = `${first.text.slice(0, bodyAt)}${strip(body)}`;
  return { ...section, parts: [{ ...first, text }, ...rest] };
}

const LEADING_MENTION_RE = /^\s*@([^\s,:]+)/u;

/** The name of the bot is not known here, so any leading mention counts as one of the bot. */
function mentionedName(section: InputSection): string[] {
  const [first] = section.parts;
  if (first?.type !== "text") return [];
  const name = LEADING_MENTION_RE.exec(first.text.slice(first.text.indexOf("\n") + 1))?.[1];
  return name === undefined ? [] : [name];
}

function sectionKey(section: InputSection): string | undefined {
  if (section.messageId === undefined) return undefined;
  return JSON.stringify([
    section.messageId,
    ...section.parts.map((part) => {
      if (part.type === "text") return stripLeadingSurfaceMetadataLine(part.text).trim();
      return part.type === "resource" ? part.uri : part;
    }),
  ]);
}

/**
 * A key covers the text and attachments too, so an edited message differs from its first version.
 * Of the metadata it has only the ID, because reactions and names change without an edit.
 * Input from history also gets the key that it has when routing took its directives out.
 */
export function discordInputKeys(messages: readonly StoredMessageV1[]): Set<string> {
  return new Set(
    messages.flatMap((message) => {
      if (message.role !== "user" || isGeneratedMessage(message)) return [];
      return splitInput(message).flatMap((section) =>
        [section, asRouted(section, mentionedName(section))].flatMap(
          (one) => sectionKey(one) ?? [],
        ),
      );
    }),
  );
}

/** The messages that these keys are for. */
export function discordInputKeyMessageIds(keys: Iterable<string>): string[] {
  return [...keys].flatMap((key) => /^\["([^"]+)"/u.exec(key)?.[1] ?? []);
}

/** A row would grow with its conversation without a limit. */
const PROMPT_MESSAGE_LIMIT = 1_000;

/** The messages that are certain to be in a prompt, or in a summary that it has. A summary of an older version has no list. */
export function joinPromptMessageIds(
  ...lists: readonly (Iterable<string> | undefined)[]
): string[] {
  const ids = new Set(lists.flatMap((list) => [...(list ?? [])]));
  return [...ids].toSorted(compareSnowflakes).slice(-PROMPT_MESSAGE_LIMIT);
}

function* inputSections(messages: readonly (BusMessageV2 | StoredMessageV1)[]) {
  for (const message of messages) {
    if (message.role !== "user" || isGeneratedMessage(message)) continue;
    if (typeof message.content === "string") {
      yield* splitSections(message.content);
      continue;
    }
    for (const part of message.content) {
      if (part.type === "text") yield* splitSections(part.text);
    }
  }
}

/** History and a batch can have many timestamps. Only the originating message dates this input. */
export function discordInputTime(
  messages: readonly (BusMessageV2 | StoredMessageV1)[],
  messageId: string,
): number | undefined {
  for (const text of inputSections(messages)) {
    const meta = parseSurfaceMetadataLine(text)?.meta;
    if (meta?.platform !== "discord" || meta.message_id !== messageId) continue;
    if (typeof meta.message_time !== "string") continue;
    const time = Date.parse(meta.message_time);
    if (Number.isFinite(time)) return time;
  }
  return undefined;
}

/** The history of a prompt can leave out messages that its reply chain has. */
export function discordInputMessageIds(
  messages: readonly (BusMessageV2 | StoredMessageV1)[],
): Set<string> {
  const ids = new Set<string>();
  for (const text of inputSections(messages)) {
    const id = discordMessageIdOf(text);
    if (id !== undefined) ids.add(id);
  }
  return ids;
}

export function withoutDiscordInput(
  messages: readonly StoredMessageV1[],
  held: ReadonlySet<string>,
  botNames: readonly string[] = [],
): StoredMessageV1[] {
  const isHeld = (section: InputSection): boolean => {
    const key = sectionKey(section);
    return key !== undefined && held.has(key);
  };
  return withoutSections(
    messages,
    (section) => isHeld(section) || isHeld(asRouted(section, botNames)),
  );
}

/** Also removes a message that has another text or another form of its files here. */
export function withoutDiscordMessages(
  messages: readonly StoredMessageV1[],
  messageIds: ReadonlySet<string>,
): StoredMessageV1[] {
  return withoutSections(
    messages,
    ({ messageId }) => messageId !== undefined && messageIds.has(messageId),
  );
}

function withoutSections(
  messages: readonly StoredMessageV1[],
  isLeftOut: (section: InputSection) => boolean,
): StoredMessageV1[] {
  return messages.flatMap((message) => {
    if (message.role !== "user" || isGeneratedMessage(message)) return [message];
    const sections = splitInput(message);
    const kept = sections.filter((section) => !isLeftOut(section));
    if (kept.length === sections.length) return [message];
    if (kept.length === 0) return [];
    const content = kept.flatMap((section, index): UserPart[] =>
      index === 0 ? section.parts : [{ type: "text", text: SECTION_SEPARATOR }, ...section.parts],
    );
    const texts = content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    return [{ ...message, content: texts.length === content.length ? texts.join("") : content }];
  });
}
