import { getDiscordSessionAliasValue, type CoreConfig } from "@stanley2058/lilac-utils";
import { Result, type Result as ResultType } from "better-result";

import { hasSurfaceChannelScopeResolver, type SurfaceAdapter } from "../adapter";
import { SurfaceToolTargetInvalid, type SurfaceToolTargetRouting } from "../protocol";
import type { SessionRefFor, SurfaceSession } from "../types";
import { isDiscordChannelAllowed, type DiscordChannelScope } from "./discord-allowlist";

function invalid(message: string): ResultType<never, SurfaceToolTargetInvalid> {
  return Result.err(new SurfaceToolTargetInvalid({ message }));
}

function mustDiscordSurfaceConfig(
  cfg: CoreConfig,
): ResultType<NonNullable<CoreConfig["surface"]["discord"]>, SurfaceToolTargetInvalid> {
  const discord = cfg.surface.discord;
  return discord ? Result.ok(discord) : invalid("surface.discord config missing");
}

function decodeDiscordSessionId(input: {
  sessionId: string;
  cfg: CoreConfig;
}): ResultType<string, SurfaceToolTargetInvalid> {
  const raw = input.sessionId.trim();
  if (raw.length === 0) return invalid("sessionId is required");

  const mentionMatch = raw.match(/^<#[0-9]+>$/u);
  if (mentionMatch) return Result.ok(raw.slice(2, -1));
  if (/^[0-9]+$/u.test(raw)) return Result.ok(raw);

  const sessionKeyMatch = raw.match(/^discord:channel:([0-9]+)$/u);
  if (sessionKeyMatch) return Result.ok(sessionKeyMatch[1]!);

  const token = raw.trim().replace(/^#+/u, "");
  const map = input.cfg.entity?.sessions?.discord ?? {};
  const tokenLc = token.toLowerCase();
  for (const [key, value] of Object.entries(map)) {
    const resolved = getDiscordSessionAliasValue(value);
    if (!resolved) continue;
    if (key.trim().replace(/^#+/u, "").toLowerCase() === tokenLc) {
      return Result.ok(resolved.discordId);
    }
  }

  if (raw.startsWith("req:")) {
    return invalid(
      `Invalid --session-id '${input.sessionId}': that looks like a requestId. ` +
        "Pass a Discord channel id (e.g. '1462714189553598555') or omit --session-id to use the active session.",
    );
  }

  return invalid(
    `Unknown sessionId alias '${input.sessionId}'. Expected a raw channelId, a <#channelId> mention, or one of the configured tokens in cfg.entity.sessions.discord.`,
  );
}

export function parseDiscordMessageTarget(
  id: string,
): { readonly channelId: string; readonly messageId: string } | null {
  const match = /^discord:(\d+):(\d+)$/u.exec(id.trim());
  return match ? { channelId: match[1]!, messageId: match[2]! } : null;
}

export function bestEffortAliasForDiscordChannelId(input: {
  channelId: string;
  cfg: CoreConfig;
}): string | undefined {
  const map = input.cfg.entity?.sessions?.discord ?? {};
  for (const [token, value] of Object.entries(map)) {
    const resolved = getDiscordSessionAliasValue(value);
    if (resolved?.discordId === input.channelId) {
      return token.trim().replace(/^#+/u, "");
    }
  }
  return undefined;
}

async function tryGetCachedSession(
  adapter: SurfaceAdapter,
  channelId: string,
): Promise<SurfaceSession | null> {
  const sessions = await adapter.listSessions();
  const chooseSessions = sessions.match<() => readonly SurfaceSession[]>({
    ok: (value) => () => value,
    err: () => () => [],
  });
  for (const session of chooseSessions()) {
    if (session.ref.platform === "discord" && session.ref.channelId === channelId) return session;
  }
  return null;
}

export async function resolveDiscordChannelScope(input: {
  adapter: SurfaceAdapter;
  channelId: string;
}): Promise<DiscordChannelScope> {
  const { adapter, channelId } = input;
  const session = await tryGetCachedSession(adapter, channelId);
  if (session?.ref.platform === "discord") {
    const { guildId, parentChannelId } = session.ref;
    return { channelId, guildId, parentChannelId };
  }
  if (!hasSurfaceChannelScopeResolver(adapter)) return { channelId };
  return { channelId, ...(await adapter.fetchChannelScope(channelId)) };
}

export function shouldAllowDiscordChannel(
  input: DiscordChannelScope & { readonly cfg: CoreConfig },
): ResultType<boolean, SurfaceToolTargetInvalid> {
  return mustDiscordSurfaceConfig(input.cfg).map(() => isDiscordChannelAllowed(input.cfg, input));
}

export const discordToolTargetRouting = {
  helpFallbackPriority: 0,
  inferRequestTarget: (requestId) => {
    if (!requestId) return null;
    const match = /^discord:([^:]+):([^:]+)$/u.exec(requestId);
    return match ? { sessionId: match[1]!, messageId: match[2]! } : null;
  },
  describeSessionIds: ({ contextSessionId, config }) => ({
    sessionIdFormats: {
      client: "discord",
      accepted: [
        { format: "123456789012345678", meaning: "Raw Discord channel id" },
        { format: "<#123456789012345678>", meaning: "Discord channel mention" },
        {
          format: "dev-chat",
          meaning:
            "Configured session alias (cfg.entity.sessions.discord maps alias -> channelId or { discord, comment })",
        },
        {
          format: "#dev-chat",
          meaning: "Configured session alias with optional leading # prefix",
        },
      ],
      notes: [
        "If the request has no session context, you must pass --session-id (or set LILAC_SESSION_ID). Some requests also allow inferring sessionId/messageId from requestId when it is 'discord:<sessionId>:<messageId>'.",
      ],
    },
    ...(contextSessionId
      ? {
          contextAlias: bestEffortAliasForDiscordChannelId({
            channelId: contextSessionId,
            cfg: config,
          }),
        }
      : {}),
  }),
  resolveSession: async ({ selector, adapter, getConfig }) => {
    const config = await getConfig();
    const decoded = decodeDiscordSessionId({ sessionId: selector, cfg: config });
    if (decoded.isErr()) return Result.err(decoded.error);
    const channelId = decoded.value;
    const scope = await resolveDiscordChannelScope({ adapter, channelId });
    const allowedResult = shouldAllowDiscordChannel({ cfg: config, ...scope });
    if (allowedResult.isErr()) return Result.err(allowedResult.error);
    const allowed = allowedResult.value;
    if (!allowed) return invalid(`Not allowed: channelId '${channelId}'`);
    const sessionRef: SessionRefFor<"discord"> = {
      platform: "discord",
      channelId,
      guildId: scope.guildId ?? undefined,
      parentChannelId: scope.parentChannelId ?? undefined,
    };
    return Result.ok({ sessionRef, config });
  },
} satisfies SurfaceToolTargetRouting<"discord">;
