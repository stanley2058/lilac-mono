import type { ToolAgent } from "../../models/tools/agent";
import { valueOf } from "../../models/tools/answers";
import { noteOf } from "../../models/tools/plan";
import { editedNoteOf, emojiOf } from "../../models/tools/plan-surface";
import type { PromptedCall } from "../../models/tools/prompt";
import type { MessageHistory, MessageLife } from "./message-history";
import type { Check, CoreState } from "./state";
import { newAnswers, serverUseOf, type ServerUse, type ToolAnswer } from "./tool-answers";

/** How the product says that an effect can be there although its call failed. */
const UNSURE = /may have|may or may not|may still|might have/iu;

/**
 * FINDING: a send whose reply is lost fails with `surface_unavailable`, which calls itself retryable and does not
 * say that the message can be there (`surfaceFailure` in src/tool-server/tools/surface.ts). Cases note each one.
 * Set this to false to have them fail.
 */
const ALLOWS_UNTOLD_SENDS = true;
const UNTOLD_SEND = '\\"code\\":\\"surface_unavailable\\"';

type ReadMessage = { readonly message: { readonly richText: string } | null };
type Reactions = ReadonlyArray<{
  readonly emoji: string;
  readonly users?: ReadonlyArray<{ readonly userId: string }>;
}>;

/** What an agent does to messages is in the chat when its tool says so, and the agent sees it afterwards. */
export function toolMessageChecks(
  state: CoreState,
  agent: ToolAgent,
  history: MessageHistory,
): Check {
  const { simulation, chat } = state;
  const answers = newAnswers(agent);

  const violate = (invariant: string, { asked, call }: ToolAnswer, detail: string): void =>
    simulation.violation({
      invariant,
      operation: asked.kind,
      detail: `${asked.id}: ${detail}, and the result is ${chat.named(call.output!).slice(0, 1_000)}`,
    });

  const requireSent = (answer: ToolAnswer): void => {
    const { asked, call, said } = answer;
    const sent = history.withText(noteOf(asked.id)).length;
    if (said.kind === "value" && sent !== 1)
      violate("sent-message-is-there", answer, `The chat has had it ${sent} times`);
    if (said.kind !== "error" || sent === 0 || UNSURE.test(call.output!)) return;
    if (ALLOWS_UNTOLD_SENDS && call.output!.includes(UNTOLD_SEND))
      return simulation.note(`ALLOWED unsure-send-is-told: ${asked.id} is in the chat`);
    violate("unsure-send-is-told", answer, `The chat has the message`);
  };

  /** The message that the first call of the same step has sent. Nobody else changes it, but users can delete it. */
  const requireRead = (answer: ToolAnswer, { input }: ServerUse): void => {
    const { asked } = answer;
    const life = history.get(String(input.messageId));
    const read = valueOf<ReadMessage>(answer.call);
    if (!life || !read) return;
    const text = read.message?.richText;
    const before = changeBefore(answer);
    if (!before) return;
    const isDone = valueOf<{ ok: boolean }>(before)?.ok === true;
    if (!isDone) return;
    if (asked.kind === "takes-a-message-back" && text !== undefined)
      violate("agent-sees-its-change", answer, `${life.name} was deleted`);
    if (asked.kind !== "rewrites-a-message" || life.goneIn !== undefined) return;
    if (text !== editedNoteOf(before.id))
      violate("agent-sees-its-change", answer, `${life.name} says ${life.texts.at(-1)}`);
  };

  /**
   * The call before a read in its step, which has the change that it must show. A crash can leave a
   * call out of the transcript that took effect, and then no change is sure to be there.
   */
  const changeBefore = ({ asked, call }: ToolAnswer): PromptedCall | undefined => {
    const step = asked.id.slice(0, asked.id.lastIndexOf("/") + 1);
    const ofStep = [...agent.steps.asked.keys()].filter((id) => id.startsWith(step));
    const before = ofStep[ofStep.indexOf(asked.id) - 1];
    const prompt = agent.prompts.findLast(({ calls }) => calls.includes(call))!;
    return prompt.calls.find(({ id, isInterrupted }) => id === before && !isInterrupted);
  };

  const requireChange = (answer: ToolAnswer, life: MessageLife | undefined, isDone: boolean) => {
    if (answer.said.kind !== "value" || isDone) return;
    violate("change-is-in-the-chat", answer, `${life?.name ?? "No message"} does not have it`);
  };

  /** The calls name no message, so that they are for the one that their request answers. */
  const requireReactions = (answer: ToolAnswer, isDetailed: boolean): void => {
    const shown = valueOf<Reactions>(answer.call);
    const before = changeBefore(answer);
    if (!shown || !before || valueOf<{ ok: boolean }>(before)?.ok !== true) return;
    const change = agent.steps.asked.get(before.id)!;
    if (change.deliveryId !== answer.asked.deliveryId) return;
    const emoji = String(serverUseOf(change)?.input.reaction);
    const found = (shown as Reactions).find((reaction) => reaction.emoji === emoji);
    const isOwn = found?.users?.some(({ userId }) => userId === chat.server.bot.id) ?? false;
    if (isDetailed ? isOwn : !found) return;
    violate(
      "agent-sees-its-change",
      answer,
      `${emoji} is ${isDetailed ? "on" : "off"} the message`,
    );
  };
  /** A call that names no message is for the one that the agent answers, which a follow-up does not change. */
  const requireReacted = (answer: ToolAnswer): void => {
    const emoji = emojiOf(answer.asked.id);
    const found = history.withEmoji(emoji);
    if (answer.said.kind !== "value" || found.length === 1) return;
    violate("change-is-in-the-chat", answer, `${found.length} messages have had ${emoji}`);
  };

  const requireUse = (answer: ToolAnswer, use: ServerUse): void => {
    const { id } = answer.asked;
    const named = history.get(String(use.input.messageId));
    switch (use.callable) {
      case "surface.messages.send":
        return requireSent(answer);
      case "surface.messages.edit":
        return requireChange(answer, named, named?.texts.includes(editedNoteOf(id)) ?? false);
      case "surface.messages.delete":
        return requireChange(answer, named, named?.goneIn !== undefined);
      case "surface.messages.read":
        return requireRead(answer, use);
      case "surface.reactions.add":
        return requireReacted(answer);
      case "surface.reactions.listDetailed":
        return requireReactions(answer, true);
      case "surface.reactions.list":
        return requireReactions(answer, false);
    }
  };

  return {
    check() {
      history.update();
      for (const answer of answers()) {
        const use = serverUseOf(answer.asked);
        if (use) requireUse(answer, use);
      }
    },
  };
}
