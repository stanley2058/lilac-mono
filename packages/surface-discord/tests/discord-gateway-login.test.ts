import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { Logger } from "@stanley2058/simple-module-logger";
import { env, parseCoreConfigV1ToUniversal } from "@stanley2058/lilac-utils";
import { Client, GatewayCloseCodes } from "discord.js";
import { z } from "zod";

import { DiscordSurfaceStore } from "@stanley2058/lilac-discord-store/discord-surface-store";
import { DiscordAdapter } from "../src/discord-adapter";
import { parseLeadingModelOverride } from "../src/discord-request-router/common";
import type { AdapterEvent } from "@stanley2058/lilac-surface-contracts/events";

const TOKEN_ENV = "LILAC_TEST_DISCORD_GATEWAY_TOKEN";
const gatewayPayload = z.object({ op: z.number() });

/** Serves gateway discovery and the gateway socket, and refuses the first `rejectedUpgrades`. */
function startGateway(options: {
  rejectedUpgrades?: number;
  closeOnIdentify?: number;
  onDiscovery?: () => Promise<void>;
  botUser?: string;
  directMessage?: string;
}) {
  const seen = { discoveries: 0, upgrades: 0, identifies: 0 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, self) {
      if (new URL(request.url).pathname.endsWith("/gateway/bot")) {
        seen.discoveries += 1;
        await options.onDiscovery?.();
        return Response.json({
          url: `ws://127.0.0.1:${self.port}`,
          shards: 1,
          session_start_limit: {
            total: 9,
            remaining: 9,
            reset_after: 3_600_000,
            max_concurrency: 1,
          },
        });
      }
      if (!request.headers.has("upgrade")) return Response.json([]);
      seen.upgrades += 1;
      if (seen.upgrades <= (options.rejectedUpgrades ?? 0))
        return new Response(null, { status: 503 });
      return self.upgrade(request) ? undefined : new Response(null, { status: 400 });
    },
    websocket: {
      open: (socket) => {
        socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }));
      },
      message: (socket, message) => {
        if (gatewayPayload.parse(JSON.parse(String(message))).op !== 2) return;
        seen.identifies += 1;
        if (options.closeOnIdentify) {
          socket.close(options.closeOnIdentify);
          return;
        }
        const user = {
          id: "1",
          username: options.botUser ?? "lilac",
          discriminator: "0",
          avatar: null,
        };
        const d = {
          v: 10,
          user,
          guilds: [],
          session_id: "session",
          resume_gateway_url: `ws://127.0.0.1:${server.port}`,
          application: { id: "1", flags: 0 },
        };
        socket.send(JSON.stringify({ op: 0, t: "READY", s: 1, d }));
        if (options.directMessage === undefined) return;
        const received = {
          id: "3",
          channel_id: "2",
          channel_type: 1,
          author: { id: "4", username: "user", discriminator: "0", avatar: null },
          content: options.directMessage,
          timestamp: "2026-01-01T00:00:00.000Z",
          edited_timestamp: null,
          type: 0,
          mentions: [user],
          mention_roles: [],
          attachments: [],
          embeds: [],
        };
        socket.send(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 2, d: received }));
      },
    },
  });
  return { seen, server };
}

function createAdapter(): { adapter: DiscordAdapter; logged: string[] } {
  const config = parseCoreConfigV1ToUniversal({
    surface: {
      discord: {
        botName: "lilac",
        tokenEnv: TOKEN_ENV,
        dbPath: ":memory:",
        allowedChannelIds: ["2"],
      },
    },
  });
  const adapter = new DiscordAdapter({
    config: { ...config, agent: { ...config.agent, systemPrompt: "(test)" } },
    reportFatalPanic: (panic) => {
      throw panic;
    },
  });
  const { logger } = adapter as unknown as { logger: Logger };
  const logged: string[] = [];
  const record = (message: unknown) => void logged.push(String(message));
  spyOn(logger, "warn").mockImplementation(record);
  spyOn(logger, "info").mockImplementation(record);
  return { adapter, logged };
}

describe("Discord gateway login", () => {
  const originalApiBaseUrl = env.discord.apiBaseUrl;

  beforeEach(() => {
    process.env[TOKEN_ENV] = "token";
  });

  afterEach(() => {
    Object.assign(env.discord, { apiBaseUrl: originalApiBaseUrl });
    delete process.env[TOKEN_ENV];
  });

  it("keeps one client reconnecting when Discord rejects the gateway socket", async () => {
    const { seen, server } = startGateway({ rejectedUpgrades: 2 });
    Object.assign(env.discord, { apiBaseUrl: `http://127.0.0.1:${server.port}/api` });
    const { adapter, logged } = createAdapter();
    try {
      await adapter.connect();

      expect(await adapter.getSelf()).toMatchObject({ userId: "1" });
      expect(seen).toEqual({ discoveries: 1, upgrades: 3, identifies: 1 });
      expect(logged.filter((message) => message.startsWith("Discord gateway"))).toEqual([
        "Discord gateway connection lost; reconnecting",
        "Discord gateway reconnected",
      ]);
    } finally {
      await adapter.disconnect();
      await server.stop(true);
    }
  });

  it("opens no gateway socket when it disconnects during gateway discovery", async () => {
    const discovery = Promise.withResolvers<void>();
    const discoveryStarted = Promise.withResolvers<void>();
    const { seen, server } = startGateway({
      onDiscovery: () => {
        discoveryStarted.resolve();
        return discovery.promise;
      },
    });
    Object.assign(env.discord, { apiBaseUrl: `http://127.0.0.1:${server.port}/api` });
    const { adapter } = createAdapter();
    const login = spyOn(Client.prototype, "login");
    try {
      const rejected = expect(adapter.connect()).rejects.toThrow("Discord adapter disconnected");
      await discoveryStarted.promise;
      await adapter.disconnect();
      await rejected;
      discovery.resolve();

      await expect(login.mock.results[0]!.value).rejects.toThrow("Discord adapter disconnected");
      expect(seen).toEqual({ discoveries: 1, upgrades: 0, identifies: 0 });
    } finally {
      login.mockRestore();
      await server.stop(true);
    }
  });

  it("fails without a retry when Discord refuses the bot's intents", async () => {
    const { seen, server } = startGateway({ closeOnIdentify: GatewayCloseCodes.DisallowedIntents });
    Object.assign(env.discord, { apiBaseUrl: `http://127.0.0.1:${server.port}/api` });
    const { adapter } = createAdapter();
    try {
      await expect(adapter.connect()).rejects.toThrow("DisallowedIntents");
      expect(seen).toEqual({ discoveries: 1, upgrades: 1, identifies: 1 });
    } finally {
      await adapter.disconnect();
      await server.stop(true);
    }
  });

  it.each([
    ["Discord has another name for the bot", "Lilac Dev", false],
    ["the store cannot read the name of the bot", "lilac", true],
  ])("finds the model that a message asks for when %s", async (_, botUser, isUnreadable) => {
    const { server } = startGateway({ botUser, directMessage: "<@1> !m:openai/other hi" });
    Object.assign(env.discord, { apiBaseUrl: `http://127.0.0.1:${server.port}/api` });
    const names = spyOn(DiscordSurfaceStore.prototype, "getUserName");
    if (isUnreadable) names.mockReturnValue(null);
    const { adapter } = createAdapter();
    const received = Promise.withResolvers<AdapterEvent>();
    await adapter.subscribe((event) => received.resolve(event));
    try {
      await adapter.connect();

      const event = await received.promise;
      const text = event.type === "adapter.message.created" ? event.message.text : undefined;
      expect(text).toBe("@lilac !m:openai/other hi");
      expect(parseLeadingModelOverride({ text: text!, botNames: ["lilac"] })).toBe("openai/other");
    } finally {
      names.mockRestore();
      await adapter.disconnect();
      await server.stop(true);
    }
  });
});
