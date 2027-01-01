import { describe, expect, it } from "bun:test";

import { parseCoreConfigV1ToUniversal, type CoreConfig } from "@stanley2058/lilac-utils";

import { createDiscordEntityMapper } from "../src/entity-mapper";
import { DiscordSurfaceStore } from "../src/discord-surface-store";

function buildCfg(): CoreConfig {
  const base = parseCoreConfigV1ToUniversal({});

  return {
    ...base,
    agent: { ...base.agent, systemPrompt: "" },
    entity: {
      users: {
        Stanley: { discord: "123", comment: "Primary operator" },
        Alice: { discord: "456" },
      },
      sessions: {
        discord: {
          ops: { discord: "789", comment: "Deploy coordination" },
        },
      },
    },
  };
}

describe("createDiscordEntityMapper.rewriteOutgoingText", () => {
  it("rewrites config-backed @Name to explicit discord mention", () => {
    const cfg = buildCfg();
    const store = new DiscordSurfaceStore(":memory:");
    const mapper = createDiscordEntityMapper({ cfg, store });

    expect(mapper.rewriteOutgoingText("hi @Stanley")).toBe("hi <@123>");
  });

  it("keeps unknown @Name tokens unchanged", () => {
    const cfg = buildCfg();
    const store = new DiscordSurfaceStore(":memory:");
    const mapper = createDiscordEntityMapper({ cfg, store });

    expect(mapper.rewriteOutgoingText("hi @NotAUser")).toBe("hi @NotAUser");
  });

  it("does not rewrite mentions inside inline and fenced code", () => {
    const cfg = buildCfg();
    const store = new DiscordSurfaceStore(":memory:");
    const mapper = createDiscordEntityMapper({ cfg, store });

    expect(mapper.rewriteOutgoingText("`@Stanley`")).toBe("`@Stanley`");
    expect(mapper.rewriteOutgoingText("```\n@Stanley\n```")).toBe("```\n@Stanley\n```");
  });
  it("rewrites config-backed #channel aliases with object-form config", () => {
    const cfg = buildCfg();
    const store = new DiscordSurfaceStore(":memory:");
    const mapper = createDiscordEntityMapper({ cfg, store });

    expect(mapper.rewriteOutgoingText("ship it in #ops")).toBe("ship it in <#789>");
  });
});

describe("createDiscordEntityMapper.normalizeIncomingText", () => {
  it("maps bot mention ids to a friendly configured bot name from store", () => {
    const cfg = buildCfg();
    const store = new DiscordSurfaceStore(":memory:");
    store.upsertUserName({
      userId: "999",
      username: "lilac",
      globalName: "lilac",
      displayName: "lilac",
      updatedTs: Date.now(),
    });

    const mapper = createDiscordEntityMapper({ cfg, store });

    expect(mapper.normalizeIncomingText("hi <@999>")).toBe("hi @lilac");
  });

  it("names the bot itself as configured, whatever the store has", () => {
    const store = new DiscordSurfaceStore(":memory:");
    const self = () => ({ userId: "999", userName: "Lilac Bot" });
    const mapper = createDiscordEntityMapper({ cfg: buildCfg(), store, self });

    expect(mapper.normalizeIncomingText("hi <@999>")).toBe("hi @Lilac_Bot");
    store.upsertUserName({ userId: "999", username: "other", updatedTs: 1 });
    expect(mapper.normalizeIncomingText("hi <@999>, <@998>")).toBe("hi @Lilac_Bot, @user_998");
  });

  it("prefers configured aliases over store display names", () => {
    const base = buildCfg();
    const existingUsers = base.entity?.users ?? {};
    const cfg: CoreConfig = {
      ...base,
      entity: {
        users: {
          ...existingUsers,
          BotAlias: { discord: "999" },
        },
        sessions: { discord: {} },
      },
    };
    const store = new DiscordSurfaceStore(":memory:");
    store.upsertUserName({
      userId: "999",
      username: "some_other_name",
      globalName: "some_other_name",
      displayName: "some_other_name",
      updatedTs: Date.now(),
    });

    const mapper = createDiscordEntityMapper({ cfg, store });

    expect(mapper.normalizeIncomingText("hi <@999>")).toBe("hi @BotAlias");
  });
});

it("reads renamed Discord entities after the mapper has resolved them", () => {
  const store = new DiscordSurfaceStore(":memory:");
  const mapper = createDiscordEntityMapper({ cfg: buildCfg(), store });
  store.upsertUserName({ userId: "999", username: "before", updatedTs: 1 });
  expect(mapper.normalizeIncomingText("<@999>")).toBe("@before");
  expect(mapper.rewriteOutgoingText("@before")).toBe("<@999>");
  store.upsertUserName({ userId: "999", username: "after", updatedTs: 2 });
  expect(mapper.normalizeIncomingText("<@999>")).toBe("@after");
  expect(mapper.rewriteOutgoingText("@after")).toBe("<@999>");
  store.close();
});
