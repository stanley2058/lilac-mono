import { Result } from "better-result";

import type { SurfaceAdapter } from "@stanley2058/lilac-surface-contracts/adapter";
import type {
  SurfaceQuestionAnswerHandler,
  SurfaceQuestionAnswerSubscription,
  SurfaceQuestionActivityHandler,
  SurfaceQuestionInteractionUpdate,
  SurfaceQuestionPort,
  SurfaceQuestionPrompt,
  SurfaceQuestionSummary,
  SurfaceQuestionTerminalState,
} from "@stanley2058/lilac-surface-contracts/question";
import type {
  ContentOpts,
  MsgRef,
  MsgRefFor,
  SendOpts,
  SessionRefFor,
} from "@stanley2058/lilac-surface-contracts/types";
import {
  buildDiscordQuestionCustomActionId,
  buildDiscordQuestionOptionActionId,
  parseDiscordQuestionActionId,
} from "./discord-question-interactions";

export type DiscordQuestionAnswerSource = {
  subscribeQuestionAnswers(
    handler: SurfaceQuestionAnswerHandler<"discord">,
    handleActivity: SurfaceQuestionActivityHandler<"discord">,
  ): Promise<SurfaceQuestionAnswerSubscription>;
};

export const DISCORD_QUESTION_ACTIVE_COLOR = 0x5865f2;
export const DISCORD_QUESTION_ANSWERED_COLOR = 0x57f287;
export const DISCORD_QUESTION_CANCELLED_COLOR = 0x99aab5;
export const DISCORD_QUESTION_INTERRUPTED_COLOR = 0xfee75c;

function questionText(prompt: SurfaceQuestionPrompt): string {
  const options = prompt.options
    .map((option) => `**${option.index}. ${option.label}**\n${option.description}`)
    .join("\n\n");
  return `**Q: ${prompt.header} (${prompt.ordinal}/${prompt.total})**\n\n${prompt.question}\n\n${options}`;
}

function questionActions(prompt: SurfaceQuestionPrompt) {
  return [
    ...prompt.options.map((option) => ({
      actionId: buildDiscordQuestionOptionActionId(option.token, option.index),
      label: String(option.index),
      style: "primary" as const,
    })),
    {
      actionId: buildDiscordQuestionCustomActionId(prompt.customToken),
      label: "Other…",
      style: "secondary" as const,
    },
  ];
}

function answeredText(summary: SurfaceQuestionSummary): string {
  const answers = summary.answers
    .map((entry, index) => {
      const value =
        entry.answer.kind === "option" ? entry.answer.label : "Custom response submitted";
      return `${index + 1}. **${entry.header}:** ${value}`;
    })
    .join("\n");
  return `**Answers**\n\n${answers}`;
}

export function discordQuestionInteractionContent(
  update: SurfaceQuestionInteractionUpdate,
): ContentOpts {
  switch (update.state) {
    case "pending":
      return {
        text: questionText(update.prompt),
        format: "markdown",
        accentColor: DISCORD_QUESTION_ACTIVE_COLOR,
        actions: questionActions(update.prompt),
      };
    case "answered":
      return {
        text: answeredText(update.summary),
        format: "markdown",
        accentColor: DISCORD_QUESTION_ANSWERED_COLOR,
        actions: [],
      };
  }
}

function terminalText(state: SurfaceQuestionTerminalState): string {
  switch (state) {
    case "cancelled":
      return "**Question cancelled**";
    case "expired":
      return "**Question expired**";
    case "interrupted":
      return "**Question interrupted**";
  }
}

function terminalColor(state: SurfaceQuestionTerminalState): number {
  switch (state) {
    case "cancelled":
    case "expired":
      return DISCORD_QUESTION_CANCELLED_COLOR;
    case "interrupted":
      return DISCORD_QUESTION_INTERRUPTED_COLOR;
  }
}

function terminalContent(state: SurfaceQuestionTerminalState): ContentOpts {
  return {
    text: terminalText(state),
    format: "markdown",
    accentColor: terminalColor(state),
    actions: [],
  };
}

function toDiscordRef({ channelId, messageId }: MsgRef): MsgRefFor<"discord"> {
  return { platform: "discord", channelId, messageId };
}

export function createDiscordQuestionPort(input: {
  readonly adapter: SurfaceAdapter;
  readonly answers: DiscordQuestionAnswerSource;
}): SurfaceQuestionPort<"discord"> {
  const send = async (
    sessionRef: SessionRefFor<"discord">,
    questionCallId: string,
    content: ContentOpts,
    options: Omit<SendOpts, "cardKey">,
  ) => {
    const cardKey = JSON.stringify(["question-card", questionCallId]);
    const sent = await input.adapter.sendMsg(sessionRef, content, { ...options, cardKey });
    return sent.map(toDiscordRef);
  };
  return {
    present: async ({ sessionRef, questionCallId, replyTo, prompt }) =>
      await send(
        sessionRef,
        questionCallId,
        discordQuestionInteractionContent({ state: "pending", prompt }),
        replyTo ? { replyTo, notifyReply: true } : {},
      ),
    update: async ({ messageRef, update }) =>
      await input.adapter.editMsg(messageRef, discordQuestionInteractionContent(update)),
    finish: async ({ messageRef, state }) =>
      await input.adapter.editMsg(messageRef, terminalContent(state)),
    presentEnd: async ({ sessionRef, questionCallId, state, presentedAt }) =>
      await send(sessionRef, questionCallId, terminalContent(state), {
        silent: true,
        cardKeySince: presentedAt,
      }),
    findCard: async ({ sessionRef, postedAfter, hasToken }) => {
      const found = await input.adapter.findCard?.(sessionRef, {
        postedAfter,
        isCard: ({ actionIds }) => {
          const matches = actionIds.map((actionId) => {
            const action = parseDiscordQuestionActionId(actionId);
            return action !== null && hasToken(action.token);
          });
          return matches.some(Boolean);
        },
      });
      return (found ?? Result.ok(null)).map((ref) => ref && toDiscordRef(ref));
    },
    subscribeAnswers: async (handler, handleActivity) =>
      await input.answers.subscribeQuestionAnswers(handler, handleActivity),
  };
}
