import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  type Message,
} from "discord.js";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import type { SurfaceAction } from "@stanley2058/lilac-surface-contracts/types";

const ACTION_PREFIX = "lilac_action:v1:";
const CUSTOM_ID_MAX_LENGTH = 100;

export class DiscordActionCustomIdInvalid extends TaggedError("DiscordActionCustomIdInvalid")<{
  readonly message: string;
}> {}

export function buildDiscordActionCustomIdResult(
  actionId: string,
): ResultType<string, DiscordActionCustomIdInvalid> {
  const customId = `${ACTION_PREFIX}${actionId}`;
  if (!actionId || customId.length > CUSTOM_ID_MAX_LENGTH) {
    return Result.err(
      new DiscordActionCustomIdInvalid({
        message: "Discord surface action ID is empty or exceeds the custom_id limit",
      }),
    );
  }
  return Result.ok(customId);
}

export function parseDiscordActionCustomId(customId: string): string | null {
  if (!customId.startsWith(ACTION_PREFIX)) return null;
  const actionId = customId.slice(ACTION_PREFIX.length);
  return actionId.length > 0 ? actionId : null;
}

export function discordActionIdsOf({ components }: Message): readonly string[] {
  return components
    .flatMap((row) => (row.type === ComponentType.ActionRow ? row.components : []))
    .flatMap(({ customId }) => (customId && parseDiscordActionCustomId(customId)) ?? []);
}

function buttonStyle(style: SurfaceAction["style"]): ButtonStyle {
  switch (style) {
    case "primary":
      return ButtonStyle.Primary;
    case "success":
      return ButtonStyle.Success;
    case "danger":
      return ButtonStyle.Danger;
    case "secondary":
      return ButtonStyle.Secondary;
  }
}

export function buildDiscordActionComponentsResult(
  actions: readonly SurfaceAction[],
): ResultType<ActionRowBuilder<ButtonBuilder>[], DiscordActionCustomIdInvalid> {
  const buildAt = (
    index: number,
    buttons: readonly ButtonBuilder[],
  ): ResultType<ButtonBuilder[], DiscordActionCustomIdInvalid> => {
    const action = actions[index];
    if (!action) return Result.ok([...buttons]);
    const customIdResult = buildDiscordActionCustomIdResult(action.actionId);
    if (customIdResult.isErr()) {
      return Result.err(customIdResult.error);
    }
    return buildAt(index + 1, [
      ...buttons,
      new ButtonBuilder()
        .setCustomId(customIdResult.value)
        .setLabel(action.label)
        .setStyle(buttonStyle(action.style)),
    ]);
  };
  const built = buildAt(0, []);
  if (built.isErr()) {
    return Result.err(built.error);
  }
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let index = 0; index < built.value.length; index += 5) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(built.value.slice(index, index + 5)),
    );
  }
  return Result.ok(rows);
}
