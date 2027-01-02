import type { ToolAgent } from "../../models/tools/agent";
import type { MessageHistory, MessageLife } from "./message-history";
import type { Check, CoreState } from "./state";
import { newAnswers, serverUseOf, type ToolAnswer } from "./tool-answers";

/** Messages as a tool shows them, oldest first. Without an edge, no message lies beyond that end. */
type Page = {
  readonly channelId: string;
  readonly items: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  /** The page has every message from here on, or from the oldest one. */
  readonly from?: string;
  /** The page ends before this message, or has the newest one. */
  readonly to?: string;
  /** Whether it leaves out a message without a text. */
  readonly hasOnlyTexts: boolean;
};

type ListedMessages = {
  readonly meta: { readonly session: { readonly channelId: string } };
  readonly messages: ReadonlyArray<{ readonly messageId: string; readonly richText: string }>;
};
type ContextItem = {
  readonly id: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly textOffset?: number;
  readonly nextTextOffset?: number;
};
type ReadThread = {
  readonly ref: string;
  readonly before?: string;
  readonly after?: string;
  readonly items: readonly ContextItem[];
};
type ReadInput = {
  readonly ref: string;
  readonly before?: string;
  readonly after?: string;
  readonly maxCharsPerItem?: number;
  readonly textOffset?: number;
};

const MESSAGE = /^discord:\d+#(\d+)$/u;
const CHANNEL = /^discord:(\d+)$/u;
/** As `view: "activity"` is refused in context.ts. */
const HIDDEN = "can read only the messages of this thread";

const isBelow = (id: string, other: string): boolean => BigInt(id) < BigInt(other);
const afterOf = (id: string): string => String(BigInt(id) + 1n);

function listedPage(value: ListedMessages, input: Record<string, unknown>): Page {
  const { limit, beforeMessageId, afterMessageId } = input;
  const items = value.messages
    .map(({ messageId, richText }) => ({ id: messageId, text: richText }))
    .toReversed();
  const isFull = items.length >= Number(limit);
  const from = isFull ? items[0]!.id : undefined;
  const page = { channelId: value.meta.session.channelId, items, hasOnlyTexts: false };
  if (afterMessageId === undefined)
    return {
      ...page,
      ...(from ? { from } : {}),
      ...(beforeMessageId ? { to: String(beforeMessageId) } : {}),
    };
  const from_ = afterOf(String(afterMessageId));
  return { ...page, from: from_, ...(isFull ? { to: afterOf(items.at(-1)!.id) } : {}) };
}

function readPage(value: ReadThread, input: ReadInput): Page {
  const page = { channelId: CHANNEL.exec(value.ref)![1]!, items: value.items, hasOnlyTexts: true };
  if (input.after)
    return { ...page, from: afterOf(input.after), to: afterOf(value.after ?? input.after) };
  return {
    ...page,
    ...(value.before ? { from: value.before } : {}),
    ...(input.before ? { to: input.before } : {}),
  };
}

/** A message says what one of its versions said. */
function isVersion({ texts, isPlain }: MessageLife, text: string): boolean {
  return !isPlain || texts.some((version) => version.trim() === text.trim());
}

function isPiece(
  life: MessageLife,
  { text, textOffset: start = 0, truncated, nextTextOffset }: ContextItem,
  { maxCharsPerItem: maxChars = 0 }: ReadInput,
): boolean {
  const end = start + maxChars;
  return life.texts.some(
    (version) =>
      text === version.slice(start, end) &&
      truncated === version.length > end &&
      nextTextOffset === (truncated ? end : undefined),
  );
}

/** What an agent reads of a conversation is what was there, without a gap between two pages. */
export function toolPageChecks(state: CoreState, agent: ToolAgent, history: MessageHistory): Check {
  const { simulation, chat } = state;
  const answers = newAnswers(agent);
  /** By step, the items of a thread that the model has seen. */
  const shown = new Map<string, Set<string>>();

  const violate = (invariant: string, { asked, call }: ToolAnswer, detail: string): void =>
    simulation.violation({
      invariant,
      operation: asked.kind,
      detail: `${asked.id}: ${chat.named(`${detail}, and the result is ${call.output}`).slice(0, 2_000)}`,
    });

  /** Whether the message was there during the whole call. */
  const stayed = ({ bornIn, goneIn }: MessageLife, { asked }: ToolAnswer): boolean =>
    bornIn <= asked.askedIn && goneIn === undefined;

  const requirePage = (answer: ToolAnswer, page: Page): void => {
    const { channelId, items, from, to } = page;
    for (const [index, { id, text }] of items.entries()) {
      const life = history.get(id);
      const wasThere = life?.channelId === channelId && !(life.goneIn! < answer.asked.askedIn);
      if (!life || !wasThere) {
        violate("page-has-real-messages", answer, `${id} was not in the channel`);
        continue;
      }
      if (!isVersion(life, text))
        violate("page-has-real-messages", answer, `${life.name} has never said "${text}"`);
      const previous = items[index - 1];
      if (previous && !isBelow(previous.id, id))
        violate("page-is-in-order", answer, `${life.name} follows ${previous.id}`);
      if ((from && isBelow(id, from)) || (to && !isBelow(id, to)))
        violate("pages-do-not-overlap", answer, `${life.name} belongs to another page`);
    }
    const ids = new Set(items.map(({ id }) => id));
    const missing = history
      .in(channelId)
      .filter((life) => stayed(life, answer) && (life.isPlain || !page.hasOnlyTexts))
      .filter(({ id }) => !(from && isBelow(id, from)) && !(to && !isBelow(id, to)))
      .find(({ id }) => !ids.has(id));
    if (missing) violate("page-has-no-gap", answer, `${missing.name} is missing`);
  };

  const requirePiece = (answer: ToolAnswer, value: ReadThread, input: ReadInput): void => {
    const [item] = value.items;
    const isAsked =
      item?.id === MESSAGE.exec(input.ref)?.[1] &&
      (item?.textOffset ?? 0) === (input.textOffset ?? 0);
    const life = item && isAsked ? history.get(item.id) : undefined;
    if (life && (!life.isPlain || isPiece(life, item!, input))) return;
    violate("piece-is-of-its-message", answer, `The message says "${life?.texts.at(-1)}"`);
  };

  /** The items of a thread are named after the messages of its channel. */
  const requireThread = (answer: ToolAnswer, value: ReadThread, input: ReadInput): void => {
    const [, channelId] = value.ref.split(":");
    const step = answer.asked.id.slice(0, answer.asked.id.lastIndexOf("/"));
    // A step that was interrupted begins with the newest items again.
    const seen = (input.before && shown.get(step)) || new Set();
    shown.set(step, seen);
    for (const { id } of value.items) {
      if (history.get(id.split(".")[0]!)?.channelId !== channelId)
        violate("page-has-real-messages", answer, `${id} is no message of the channel`);
      if (seen.has(id)) violate("pages-do-not-overlap", answer, `${id} was shown before`);
      seen.add(id);
    }
  };

  const requireRead = (answer: ToolAnswer): void => {
    const { asked, said } = answer;
    const input = asked.input as ReadInput;
    if (asked.kind === "asks-for-hidden-activity") {
      if (said.kind === "value" || (said.kind === "error" && !said.text.includes(HIDDEN)))
        violate("activity-stays-hidden", answer, "A run may not read the tool calls of a channel");
      return;
    }
    if (said.kind !== "value") return;
    const value = said.value as ReadThread;
    if (asked.kind === "reads-a-message-in-pieces") return requirePiece(answer, value, input);
    if (CHANNEL.test(value.ref)) return requirePage(answer, readPage(value, input));
    requireThread(answer, value, input);
  };

  return {
    check() {
      history.update();
      for (const answer of answers()) {
        const { asked, said } = answer;
        if (asked.toolName === "context" && Reflect.get(asked.input, "action") === "read") {
          requireRead(answer);
          continue;
        }
        const use = serverUseOf(asked);
        if (use?.callable !== "surface.messages.list" || said.kind !== "value") continue;
        requirePage(answer, listedPage(said.value as ListedMessages, use.input));
      }
    },
  };
}
