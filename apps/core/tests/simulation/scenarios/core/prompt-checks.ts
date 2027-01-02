import { BOT, RELAY } from "../../models/chat";
import { DIVIDER } from "../../models/discord/view";
import { namesIn } from "../../models/language-model";
import { mentionsBesideAReply } from "./blocks";
import { isOfTool } from "../../models/tools/plan-surface";
import type { Check, CoreState, Message, Request } from "./state";
import type { Fate, Talk, Version } from "./talk";

const HEADER = /<LILAC_META:v1>(\{.*?\})<\/LILAC_META:v1>/gu;
/** What a message says from its name on. In front of it stand mentions and directives, which a prompt can leave out. */
const SAYING = /channel-\d+\/message-\d+(?:(?! <LILAC)[^\n])*/u;
/** Core has heard of a change after this long when nothing disturbs it. */
const HEARD_MS = 1_000;
const FAILED: ReadonlySet<string> = new Set([
  "request composition failed",
  "request delivery failed",
]);
/** As in request-composition.ts: how much of a channel a prompt has by itself. */
const MOST_MESSAGES = 8;
const MAX_AGE_MS = 3 * 60 * 60_000;
/** As in discord-request-router.ts: what a prompt says that the router had to make without the channel. */
const WITHOUT_CHANNEL = "System notice: The messages before this one could not be read.";

/**
 * Whether a prompt has to begin with what the channel says. Core takes the mode when it begins with a message. Somebody
 * can change it while Core still makes the prompt, so the mode of that moment counts, or what the request says.
 */
export function needsChannel(mode: Request["mode"], wasActive: boolean): boolean {
  return mode === "active" || wasActive;
}

/** A message of a user as a prompt shows it. */
type Quoted = {
  readonly name: string;
  readonly saying: string;
  readonly author: string;
  readonly reactions: readonly string[];
};

function quotesIn(texts: readonly string[], named: (text: string) => string): readonly Quoted[] {
  return texts.flatMap((text) => {
    const parts = named(text).split(HEADER);
    return parts.flatMap((header, index) => {
      const saying = index % 2 === 1 ? SAYING.exec(parts[index + 1]!)?.[0] : undefined;
      if (!saying) return [];
      const { user_name: author, reactions = [] } = JSON.parse(header) as {
        readonly user_name: string;
        readonly reactions?: readonly string[];
      };
      return [{ name: saying.split(/[ ,]/u)[0]!, saying, author, reactions }];
    });
  });
}

function sayingOf({ text }: Version): string {
  return SAYING.exec(text)?.[0] ?? "";
}

/** Where Core replaces the history with the beginnings of its messages, the end of one can be missing. */
function hasSaid(version: Version, saying: string): boolean {
  const said = sayingOf(version);
  return saying.endsWith("...") ? said.startsWith(saying.slice(0, -3)) : said === saying;
}

/**
 * What must hold for the prompt that the router makes, whatever people do to the messages meanwhile:
 * - A message has a text that it has had, and its author. A context message has the text and the emojis that it had
 *   when a prompt first had it, and later prompts repeat that.
 * - A context message that somebody deleted before is not there.
 * - Nothing that is older than a divider is there, unless the message replies to it. Nobody sees the divider itself.
 * - In a channel where the bot reads all, the latest messages are there, up to eight, and none that is older than
 *   three hours. `!continue` brings as many as it says.
 */
export function promptChecks(state: CoreState, talk: Talk): Check {
  const { simulation, chat, requests } = state;
  const checked = new Set<string>();
  /** When a prompt first had a message. Core keeps it as it was then. */
  const firstIn = new Map<string, number>();
  /** By message, whether its channel was active when Core first asked Discord for it. */
  const begunInActive = new Map<string, boolean>();
  chat.rest.onAsk = (channel, id) => {
    const name = `${channel}/${id}`;
    if (!begunInActive.has(name)) begunInActive.set(name, state.isActive);
  };

  /** Whether Core has heard of what happened then, because nothing has gone wrong since. */
  const isHeard = (at: number): boolean =>
    simulation.disturbedUntil < at &&
    chat.server.unsteadyAt < at &&
    (state.live?.generation.startedAt ?? Number.POSITIVE_INFINITY) <= Math.max(at, 0) &&
    simulation.now > at + HEARD_MS;

  /** Whether an earlier life of Core can have stored the message for a prompt that nobody ever saw. */
  const isOfEarlierLife = (name: string): boolean => {
    const startedAt = state.live?.generation.startedAt ?? Number.POSITIVE_INFINITY;
    return startedAt > Math.max(state.messageNamed(name)!.writtenAt, 0);
  };

  /**
   * Whether Core has made the prompt after what happened then. It reads the messages from Discord for each prompt, so no
   * fault can hide a change from it, unless an earlier attempt has already stored the message.
   */
  const isRead = (at: number, { inputs }: Request, name: string): boolean => {
    const asked = state.messageNamed(inputs.at(-1) ?? "")?.writtenAt ?? Number.NEGATIVE_INFINITY;
    const { writtenAt } = state.messageNamed(name)!;
    const isRepeated = state.logs.some(
      (entry) => FAILED.has(entry.message) && entry.at >= writtenAt,
    );
    return asked > at + HEARD_MS && !isRepeated;
  };

  const complain = (invariant: string, operation: string, detail: string): never =>
    simulation.violation({ invariant, operation, detail });

  const requireTruth = (quoted: Quoted, request: Request): void => {
    const message = state.messageNamed(quoted.name);
    if (!message) return;
    if (quoted.author !== (message.user === RELAY ? BOT : message.user))
      complain(
        "prompt-names-the-author",
        "author",
        `${quoted.name} is of ${message.user}, not of ${quoted.author}`,
      );
    const fate = talk.fates.get(message.id);
    const versions = fate?.versions ?? [];
    if (versions.length > 0 && !versions.some((version) => hasSaid(version, quoted.saying)))
      complain("prompt-has-what-was-said", "text", `${quoted.name} never said ${quoted.saying}`);
    const ofUsers = quoted.reactions.filter((emoji) => !isOfTool(emoji));
    if (ofUsers.length > 0 && fate?.reactedAt === undefined)
      complain(
        "prompt-has-what-was-said",
        "reaction",
        `Nobody has put ${ofUsers.join(" ")} on ${quoted.name}`,
      );
    if (!fate || request.inputs.includes(quoted.name)) return;
    requireNews(quoted, fate, request);
  };

  /** What Core has heard of a context message before a prompt first had it is in that prompt. */
  const requireNews = ({ name, saying, reactions }: Quoted, fate: Fate, request: Request): void => {
    if (firstIn.has(name) || isOfEarlierLife(name)) return;
    const latest = fate.versions.at(-1)!;
    if (fate.versions.length > 1 && isRead(latest.at, request, name) && !hasSaid(latest, saying))
      complain(
        "prompt-has-the-latest",
        "text",
        `A prompt says ${saying}, but it is ${sayingOf(latest)} for long`,
      );
    if (fate.reactedAt !== undefined && isHeard(fate.reactedAt) && reactions.length === 0)
      complain("prompt-has-the-latest", "reaction", `A prompt has ${name} without its emoji`);
    if (fate.deletedAt !== undefined && isRead(fate.deletedAt, request, name))
      complain(
        "prompt-has-nothing-deleted",
        "context",
        `A prompt has ${name}, which is long deleted`,
      );
  };

  /** The messages before the one that the prompt is for, oldest first, since the last divider. */
  const before = (request: Request): { messages: readonly Message[]; dividedAt: number } => {
    const newest = state.messageNamed(request.inputs.at(-1)!);
    const all = chat.list(request.channel);
    const until = all.findIndex(({ id }) => id === newest?.id);
    const older = until < 0 ? [] : all.slice(0, until);
    const at = older.findLastIndex(({ author, text }) => author === BOT && text.includes(DIVIDER));
    const messages = older
      .slice(at + 1)
      .map(({ id }) => state.messageNamed(`${request.channel}/${id}`));
    return {
      messages: messages.filter((message) => message !== undefined),
      dividedAt: at < 0 ? Number.NEGATIVE_INFINITY : chat.server.get(older[at]!.id)!.createdAt,
    };
  };

  /** Whether the prompt begins a request with what the channel says, and not with a chain of replies. */
  const isOfChannel = ({ inputs, queue, mode, requestId, id }: Request): boolean => {
    if (queue !== "prompt" || inputs.length === 0) return false;
    if (!needsChannel(mode, begunInActive.get(inputs.at(-1)!) ?? state.isActive)) return false;
    if (requestId.startsWith("queued:") || inputs.some((name) => state.messageNamed(name)?.replyTo))
      return false;
    if (mentionsBesideAReply(state, inputs.at(-1)!)) return false;
    return ![...requests.values()].some(
      (other) => other.requestId === requestId && other.id !== id,
    );
  };

  /** Whether an answer below the divider names the message. That answer is in the prompt as the chat shows it. */
  const isNamedSince = (name: string, dividedAt: number): boolean =>
    chat.answers.some(
      ({ id, text }) => namesIn(text).includes(name) && chat.server.get(id)!.createdAt >= dividedAt,
    );

  const requireChannel = (request: Request): void => {
    if (!isOfChannel(request)) return;
    const { inputs, names } = request;
    const newest = state.messageNamed(inputs.at(-1)!)!;
    const { messages, dividedAt } = before(request);
    const context = [...names]
      .filter((name) => !inputs.includes(name))
      .map((name) => state.messageNamed(name)!);
    // A reply opens the conversation before a divider again, also for what comes next to it.
    const isReopened = context.some(({ replyTo }) => replyTo);
    const undivided = context.find(
      ({ name, writtenAt }) => writtenAt < dividedAt && !isNamedSince(name, dividedAt),
    );
    if (undivided && isHeard(dividedAt) && !isReopened)
      complain(
        "divider-ends-the-context",
        "prompt",
        `The prompt for ${newest.name} has ${undivided.name}, which is older than the divider`,
      );
    const count = [...names]
      .map((name) => talk.continues.get(name))
      .find((wanted) => wanted !== undefined);
    const stale = context.find(
      ({ name, sentAt }) => !firstIn.has(name) && newest.sentAt - sentAt > MAX_AGE_MS,
    );
    if (stale && count === undefined && !isReopened)
      complain(
        "context-is-recent",
        "age",
        `The prompt for ${newest.name} has ${stale.name}, which is older than three hours`,
      );
    requireLatest(request, newest, messages, count);
  };

  const requireLatest = (
    request: Request,
    newest: Message,
    messages: readonly Message[],
    count: number | undefined,
  ): void => {
    const own = talk.continues.get(newest.name);
    if (count !== own) return;
    // Its own messages and the answers of the bot count too, also one that went away after Core had read the channel.
    const all = chat.server.messages.filter(
      ({ channel, deletedAt }) =>
        channel === request.channel && (deletedAt ?? newest.writtenAt) >= newest.writtenAt,
    );
    const end = all.findIndex(({ name }) => name === newest.id);
    const window = new Set(
      all.slice(Math.max(0, end + 1 - (own ?? MOST_MESSAGES)), end + 1).map(({ name }) => name),
    );
    const expected = messages.filter(({ id }) => window.has(id));
    let from = expected.length;
    for (let index = expected.length - 1; index >= 0; index -= 1) {
      const { sentAt } = expected[index]!;
      const next = expected[index + 1]?.sentAt ?? newest.sentAt;
      if (
        own === undefined &&
        (next - sentAt > MAX_AGE_MS / 2 || newest.sentAt - sentAt > MAX_AGE_MS / 2)
      )
        break;
      from = index;
    }
    // Core reads the channel from Discord for each prompt, so no fault since then excuses a missing message. Only when
    // a fault keeps Core from that does it make a prompt without the channel, and says so there.
    const missing = expected.slice(from).find(({ name }) => !request.names.has(name));
    if (!missing) return;
    const saysSo = request.texts.some((text) => text.includes(WITHOUT_CHANNEL));
    if (saysSo && !isHeard(missing.writtenAt)) return;
    complain(
      "context-is-complete",
      own === undefined ? "latest" : "continue",
      `The prompt for ${newest.name} does not have ${missing.name}, but ${[...request.names].join(" ")}`,
    );
  };

  return {
    check() {
      for (const request of requests.values()) {
        if (checked.has(request.id)) continue;
        checked.add(request.id);
        if (request.texts.some((text) => text.includes(DIVIDER)))
          complain(
            "divider-ends-the-context",
            "marker",
            `The prompt for ${request.inputs.join(" ")} shows a divider`,
          );
        for (const quoted of quotesIn(request.texts, (text) => chat.named(text)))
          requireTruth(quoted, request);
        requireChannel(request);
        for (const name of request.names) if (!firstIn.has(name)) firstIn.set(name, simulation.now);
      }
    },
  };
}
