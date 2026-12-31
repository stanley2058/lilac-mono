import type { DiscordServer, Message } from "./server";

/** As in embed-pusher.ts. */
const STREAMING_INDICATOR = "⚪";
const COLOR_INCOMPLETE = 0xffff00;
const PLACEHOLDERS: ReadonlySet<string> = new Set([
  "*Replying...*",
  "*Steering...*",
  "*Interrupted...*",
  "*<empty_string>*",
]);
/** What ends a message whose rest is lost. It stands below the text, or alone where there is none. */
const LOST_REST = "*The rest of this answer was lost.*";
const CANCEL = "lilac_cancel:";
/** As in discord-actions.ts. The buttons of questions and of workflow cards begin with it. */
const ACTION = "lilac_action:v1:";
/** Production sets this flag on what is not the answer itself. */
const SUPPRESS_NOTIFICATIONS = 1 << 12;

/** What a message says that ends the context of a conversation. */
export const DIVIDER = "[LILAC_SESSION_DIVIDER]";

type Button = {
  readonly custom_id?: string;
  readonly label?: string;
  readonly disabled?: boolean;
};

/** The buttons that a user can press. */
function buttonsOf({ payload }: Message): readonly Button[] {
  const rows = (payload.components ?? []) as ReadonlyArray<{ components?: readonly Button[] }>;
  return rows.flatMap(({ components = [] }) => components).filter(({ disabled }) => !disabled);
}

/** The Cancel button that a user can press, by what it sends. */
export function cancelButtonOf(message: Message): string | undefined {
  return buttonsOf(message).find(({ custom_id }) => custom_id?.startsWith(CANCEL))?.custom_id;
}

/** A button of a question or of a workflow card. */
export type ActionButton = { readonly label: string; readonly press: string };

export function actionButtonsOf(message: Message): readonly ActionButton[] {
  return buttonsOf(message).flatMap(({ custom_id, label = "" }) =>
    custom_id?.startsWith(ACTION) ? [{ label, press: custom_id }] : [],
  );
}

/** Whether a message of the bot says that more is to come: a sign of streaming, or a placeholder. */
export function isUnfinished({ payload }: Message): boolean {
  if (PLACEHOLDERS.has(payload.content.trim())) return true;
  return payload.embeds.some(
    ({ color, description }) =>
      color === COLOR_INCOMPLETE || description?.trimEnd().endsWith(STREAMING_INDICATOR),
  );
}

/** Whether a message of the bot says that the rest of its answer is lost. */
export function saysRestIsLost({ payload }: Message): boolean {
  if (payload.content === LOST_REST) return true;
  return payload.embeds.some(
    ({ description, fields = [] }) =>
      description === LOST_REST || fields.some(({ value }) => value === LOST_REST),
  );
}

/** Whether it went out without a notification, as previews and what stays of them do. */
export function isPreview({ payload }: Message): boolean {
  return ((payload.flags ?? 0) & SUPPRESS_NOTIFICATIONS) !== 0;
}

/** What a message says, without the signs of progress, the line of statistics, and the note of a lost rest. */
export function textOf({ payload }: Message): string {
  const descriptions = payload.embeds.map(({ description = "" }) =>
    description.trimEnd().endsWith(STREAMING_INDICATOR)
      ? description.trimEnd().slice(0, -STREAMING_INDICATOR.length).trimEnd()
      : description,
  );
  return [payload.content, ...descriptions]
    .filter((text) => text !== "" && text !== LOST_REST && !PLACEHOLDERS.has(text.trim()))
    .join("\n");
}

export type Answer = {
  /** In the order in which they stand in the channel. */
  readonly parts: readonly Message[];
  readonly text: string;
  readonly unfinished: boolean;
  /** Set while a user can still press Cancel on it. */
  readonly cancelButton: string | undefined;
};

/** What Core has said of the messages of the bot, by their names. */
type Origin = {
  /** The request that a message is for, where that is known. */
  readonly requestOf: (name: string) => string | undefined;
  /** Whether it is a message beside the answers: a card, a notice, or what a tool sends. */
  readonly isAside: (name: string) => boolean;
};

const UNKNOWN: Origin = { requestOf: () => undefined, isAside: () => false };

/**
 * The messages of the bot that belong to a message of a user. The first part answers it. A later part answers the
 * part before it, or nothing: then it belongs to the message of the bot before it, because Core writes one answer
 * at a time in a channel, unless both are known to be for different requests. A divider also answers nothing, but
 * belongs to no answer. What Core sends beside its answers belongs to none either.
 */
export function outputFor(
  server: DiscordServer,
  name: string,
  { requestOf, isAside }: Origin = UNKNOWN,
): readonly Message[] {
  const target = server.get(name);
  if (!target) return [];
  const belonging = new Set<Message>();
  let previous: Message | undefined;
  for (const message of server.messages) {
    if (!message.own || message.channel !== target.channel || isAside(message.name)) continue;
    const before = previous && isForAnother(previous, message, requestOf) ? undefined : previous;
    const answered = message.meantFor === undefined ? before : server.get(message.meantFor);
    const isPart = answered === target || (answered !== undefined && belonging.has(answered));
    if (isPart && !message.payload.content.includes(DIVIDER)) belonging.add(message);
    previous = message;
  }
  return [...belonging].filter(({ deleted }) => !deleted);
}

function isForAnother(before: Message, message: Message, requestOf: Origin["requestOf"]): boolean {
  const [one, other] = [requestOf(before.name), requestOf(message.name)];
  return one !== undefined && other !== undefined && one !== other;
}

/**
 * What a user sees as the answer to a message. While nothing else is there, it is the preview. Afterwards a
 * preview is not a part of it, but a leftover.
 */
export function answerTo(server: DiscordServer, name: string): Answer {
  const shown = outputFor(server, name);
  const parts = preferred(preferred(shown, isPreview), isUnfinished);
  return {
    parts,
    text: parts.map(textOf).filter(Boolean).join("\n"),
    unfinished: parts.some(isUnfinished),
    cancelButton: shown.map(cancelButtonOf).find((button) => button !== undefined),
  };
}

/** The messages without a flaw, or all when each has it. */
function preferred(
  messages: readonly Message[],
  hasFlaw: (message: Message) => boolean,
): readonly Message[] {
  const flawless = messages.filter((message) => !hasFlaw(message));
  return flawless.length > 0 ? flawless : messages;
}

function isLeftBehind(message: Message): boolean {
  return isUnfinished(message) || cancelButtonOf(message) !== undefined;
}

/** What no user should see once nothing runs: messages that promise more, or that still offer to cancel. */
export function leftoversIn(
  server: DiscordServer,
  channel: string,
  origin?: Origin,
): readonly Message[] {
  const messages = server.in(channel);
  const beside = messages
    .filter(({ own }) => !own)
    .flatMap(({ name }) => leftoversFor(server, name, origin));
  return messages.filter(
    (message) => message.own && (isLeftBehind(message) || beside.includes(message)),
  );
}

/**
 * Those among the output for one message, and a preview that stands beside the final answer. An answer that moved below
 * a message can stand there with that of the next request.
 */
export function leftoversFor(
  server: DiscordServer,
  name: string,
  origin: Origin = UNKNOWN,
): readonly Message[] {
  const shown = outputFor(server, name, origin);
  const { requestOf } = origin;
  const answers = shown.filter((message) => !isPreview(message));
  const isBesideAnswer = (message: Message): boolean =>
    isPreview(message) && answers.some((answer) => !isForAnother(answer, message, requestOf));
  return shown.filter((message) => isLeftBehind(message) || isBesideAnswer(message));
}
