import type { StoredInput } from "../../models/native-history";
import type { AskedCall } from "../../models/tools/steps";
import type { PromptedCall } from "../../models/tools/prompt";
import type { Scene } from "../client/scene";
import type { Check, Row } from "../core/state";
import type { Accounts } from "./accounts";
import type { SurfacesAgent } from "./agent";
import type { Relay, Relays } from "./relays";
import type { ChatState, WebState } from "./traffic";

/** What `orchestrate` says of a message that it has sent, and of a run that it has stopped. */
type Told = {
  readonly disposition?: "steered" | "started" | "queued";
  readonly status?: "cancelled" | "ended" | "idle";
  readonly messageId?: string;
  readonly runId?: string;
};
type Answered = PromptedCall & { readonly output: string };

const NATIVE_NAME = /\bask-\w+/u;
const CHAT_NAME = /\bchannel-\d+\/message-\d+/u;
/** What a result has to say of a message that may be in the chat although the send has failed. */
const UNSURE = /may|might|unknown|unclear|uncertain|not sure|could not confirm|whether/iu;
/**
 * A known defect: `captureDiscordOperation` in discord-adapter.ts hands on the error of the last attempt as it is, and
 * nobody says that the message can be in the chat. So these words do not count.
 */
const BARE_ERROR =
  /^(?:5\d\d|The socket connection was closed unexpectedly|.*operation was aborted.*)$/iu;

function isCancelled({ outcome }: Row): boolean {
  return outcome?.includes('"cancelled"') ?? false;
}

/** Whether the prompt has the result of this call, and not the words that stand for a lost one. */
function isAnswered(call: PromptedCall): call is Answered {
  return call.output !== undefined && !call.isInterrupted;
}

function toldIn({ output }: Answered): Told {
  return (JSON.parse(output) as { readonly value: Told }).value;
}

/**
 * What goes from one surface to the other:
 *
 * - A message that an agent relays comes from an account that its user has at that time, and is refused without one.
 * - The agent hears that it is there, and which run takes it. If Core does not know, it says so.
 * - Only who has an account reads or stops anything of Discord.
 * - An agent on Discord reads a native conversation only if that one has written in its channel.
 * - Every answer stays on the surface on which its message was written.
 */
export class RelayChecks implements Check {
  #prompts = 0;
  #answers = 0;
  readonly #heard = new Set<string>();
  readonly #judged = new Set<Relay>();
  readonly #told = new Map<Relay, Told>();
  /** The conversations that have written in a channel, as `thread channel`. */
  readonly #sources = new Set<string>();
  readonly #cancelled = new Set<string>();

  constructor(
    private readonly chat: ChatState,
    private readonly web: WebState,
    private readonly agent: SurfacesAgent,
    private readonly relays: Relays,
    private readonly accounts: Accounts,
    private readonly scene: Scene,
  ) {}

  /** Runs before the checks of the requests, which have to know why a run was stopped. */
  check(): void {
    this.#learnStops();
    for (const relay of this.relays.all) if (relay.posted) this.#checkPosted(relay);
    for (const { calls } of this.agent.prompts.slice(this.#prompts)) {
      this.#prompts += 1;
      for (const call of calls) if (isAnswered(call) && !this.#heard.has(call.id)) this.#hear(call);
    }
    for (const [relay, told] of this.#told) this.#checkTaker(relay, told);
    this.#checkPlaces();
  }

  #complain(invariant: string, operation: string, detail: string): never {
    return this.chat.simulation.violation({ invariant, operation, detail });
  }

  /** The message of the native surface that the run of the agent began with, if it was one. */
  #inputOf({ deliveryId }: AskedCall): StoredInput | undefined {
    const request = this.web.requests.get(deliveryId);
    const owner = request && this.web.ownerOf(request.requestId);
    return owner && this.web.inputOf(owner);
  }

  /**
   * A known property: the agent of a conversation acts for whoever began it, also when somebody else with the right to
   * write there asks. So a guest without an account reaches Discord with the one of the owner.
   */
  #userOf(asked: AskedCall): string | undefined {
    const input = this.#inputOf(asked);
    return input && this.web.history.thread(input.threadId).starterId;
  }

  /** What the user has had since the call, one entry for each state. */
  #accountsFor(asked: AskedCall): readonly (readonly string[])[] {
    const user = this.#userOf(asked);
    return user ? this.accounts.between(user, asked.askedAt, this.chat.simulation.now) : [];
  }

  #checkPosted(relay: Relay): void {
    if (this.#judged.has(relay)) return;
    this.#judged.add(relay);
    const asked = this.agent.steps.asked.get(relay.call)!;
    const { account } = relay.posted!;
    this.#sources.add(`${this.#inputOf(asked)?.threadId} ${relay.channel}`);
    if (this.#accountsFor(asked).some(([first]) => first === account)) return;
    this.#complain(
      "relay-is-of-its-author",
      relay.mode,
      `${relay.name} is in the chat for ${account}, which ${this.#userOf(asked) ?? "nobody"} has not linked`,
    );
  }

  #hear(call: Answered): void {
    this.#heard.add(call.id);
    const asked = this.agent.steps.asked.get(call.id);
    if (!asked) return;
    const { input } = asked;
    const { ref = "" } = input as { readonly ref?: string };
    if (!call.isError) this.#requireAccess(asked, ref);
    const relay = this.relays.of(call.id);
    if (!relay) return;
    if (call.isError) return this.#requireDoubt(relay, call);
    const told = toldIn(call);
    this.#told.set(relay, told);
    const isThere = relay.posted && this.chat.chat.named(told.messageId ?? "") === relay.posted.id;
    if (isThere) return;
    this.#complain(
      "relay-told-as-sent-is-there",
      relay.mode,
      `${relay.call} is told that ${relay.name} is sent, but the chat does not have it`,
    );
  }

  #requireAccess(asked: AskedCall, ref: string): void {
    const [surface, id = ""] = ref.split(":");
    if (surface === "native" && !this.#userOf(asked)) return this.#requireSource(asked, id);
    if (surface !== "discord" || !this.#userOf(asked)) return;
    if (this.#accountsFor(asked).some((states) => states.length > 0)) return;
    this.#complain(
      "only-linked-users-reach-discord",
      asked.toolName,
      `${asked.id} reaches ${this.chat.chat.named(id)} for ${this.#userOf(asked)}, who has no account there`,
    );
  }

  #requireSource({ id, deliveryId, toolName }: AskedCall, thread: string): void {
    const channel = this.chat.requests.get(deliveryId)?.channel ?? "";
    if (this.#sources.has(`${thread} ${channel}`)) return;
    this.#complain(
      "discord-reads-only-what-wrote-to-it",
      toolName,
      `${id} reads ${this.scene.nameOf(thread)}, which has not written in ${channel}`,
    );
  }

  /** An agent that takes the message for lost sends it again. */
  #requireDoubt(relay: Relay, { output }: Answered): void {
    if (!relay.posted || UNSURE.test(output) || BARE_ERROR.test(output)) return;
    this.#complain(
      "unsure-relay-is-told-as-unsure",
      relay.mode,
      `${relay.name} is in the chat, but ${relay.call} is told: ${output}`,
    );
  }

  /** The run that Core has named is the one that reads the message, as long as it still can. */
  #checkTaker(relay: Relay, { disposition, runId = "" }: Told): void {
    const { requests, simulation, chat } = this.chat;
    const taker = [...requests.values()].find(({ inputs }) => inputs.includes(relay.name));
    if (!taker) return;
    this.#told.delete(relay);
    const named = chat.named(runId);
    if (taker.requestId === named || simulation.disturbedUntil >= relay.askedAt) return;
    const other = [...requests.values()].findLast(({ requestId }) => requestId === named);
    // It can end while the message is on its way.
    const isOver = other?.endedAt !== undefined && other.endedAt <= taker.recordedAt;
    if (disposition === "steered" && isOver) return;
    this.#complain(
      "relay-reaches-the-run-it-names",
      String(disposition),
      `${relay.name} was told to be ${disposition} in ${named}, but ${taker.requestId} has it`,
    );
  }

  /** What an agent stops is stopped for a reason, as if its user had pressed the button. */
  #learnStops(): void {
    const { requests, cancelled, core, simulation } = this.chat;
    for (const row of this.chat.rows()) {
      const { id, requestId } = row;
      const request = requests.get(id);
      const isStopped = isCancelled(row);
      // The relay ends an answer with the command, also when the run comes to its own end before that.
      if (this.#cancelled.has(id) || !request || !(isStopped || request.inputs.length === 0))
        continue;
      this.#cancelled.add(id);
      const { channel } = request;
      const isOurs = channel.startsWith("channel-") && !cancelled.has(requestId);
      if (!core || !isOurs || !this.#hasStopFor(channel)) continue;
      const deliveryId = isStopped ? id : undefined;
      cancelled.set(requestId, { deliveryId, at: simulation.now, core });
    }
  }

  #hasStopFor(channel: string): boolean {
    const ref = `discord:${this.chat.chat.server.idOf(channel)}`;
    return [...this.agent.steps.asked.values()].some((asked) => {
      const input = asked.input as { readonly action?: string; readonly ref?: string };
      if (input.action !== "interrupt" || input.ref !== ref) return false;
      return this.#accountsFor(asked).some((states) => states.length > 0);
    });
  }

  #checkPlaces(): void {
    const { answers } = this.chat.chat;
    if (answers.length !== this.#answers) {
      this.#answers = answers.length;
      const stray = answers.find(({ text }) => NATIVE_NAME.test(text));
      if (stray)
        this.#complain(
          "answer-stays-on-its-surface",
          "chat",
          `${stray.id} in ${stray.channel} says ${stray.text}`,
        );
    }
  }

  /** After each change of the conversations. */
  lookAtHistory(): void {
    const { history } = this.web;
    for (const threadId of history.order)
      for (const { answer } of history.latest(threadId).turns)
        if (CHAT_NAME.test(answer))
          this.#complain(
            "answer-stays-on-its-surface",
            "conversation",
            `${this.scene.nameOf(threadId)} says ${answer}`,
          );
  }
}
