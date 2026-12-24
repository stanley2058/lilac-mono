import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ensurePromptWorkspace,
  parseCoreConfigV1ToUniversal,
  type CoreConfig,
} from "@stanley2058/lilac-utils";

import {
  DiscoveryService,
  type DiscoverySearchInput,
} from "@stanley2058/lilac-conversation-memory/discovery-service";
import { DiscordSearchStore } from "@stanley2058/lilac-discord-store/discord-search-store";
import { Discovery } from "../src/tool-server/tools/discovery";
import { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";

function testConfig(input: unknown): CoreConfig {
  const cfg = parseCoreConfigV1ToUniversal(input);
  return { ...cfg, agent: { ...cfg.agent, systemPrompt: "(test)" } };
}

describe("tool-server discovery", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function makeFixture() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "lilac-discovery-"));
    tempDirs.push(root);
    const dataDir = path.join(root, "data");
    await fs.mkdir(dataDir, { recursive: true });
    await ensurePromptWorkspace({ dataDir, overwrite: true });

    await Bun.write(
      path.join(dataDir, "prompts", "MEMORY.md"),
      ["# Memory", "", "Remember the deploy playbook.", "Check release notes first."].join("\n"),
    );
    await Bun.write(
      path.join(dataDir, "prompts", "HEARTBEAT.md"),
      ["# Heartbeat", "", "Track deploy follow-ups.", "Escalate broken releases."].join("\n"),
    );
    await Bun.write(
      path.join(dataDir, "prompts", "heartbeat", "archive", "2026-03-27.md"),
      ["Yesterday deploy review", "", "Remember the deploy checklist.", "Archive note."].join("\n"),
    );

    const cfg = testConfig({
      entity: {
        sessions: {
          discord: {
            ops: "c1",
          },
        },
        users: {
          releaseCaptain: {
            discord: "u2",
          },
        },
      },
    });

    const discordSearchStore = new DiscordSearchStore(path.join(root, "discord-search.db"));
    const transcriptStore = new SqliteTranscriptStore(path.join(root, "transcripts.db"));
    const discoveryService = new DiscoveryService({
      dbPath: path.join(root, "discovery.db"),
      dataDir,
      discordSearchStore,
      transcriptStore,
      getConfig: async () => cfg,
    });

    const now = Date.now();
    const previousYearTs = new Date(new Date().getFullYear() - 1, 0, 2, 15, 4, 0, 0).getTime();
    discordSearchStore.upsertMessages([
      {
        ref: { platform: "discord", channelId: "c1", messageId: "m1" },
        session: { platform: "discord", channelId: "c1" },
        userId: "u1",
        userName: "alice",
        text: "start release prep",
        ts: now - 60_000,
      },
      {
        ref: { platform: "discord", channelId: "c1", messageId: "m2" },
        session: { platform: "discord", channelId: "c1" },
        userId: "u2",
        userName: "bob",
        text: "deploy completed successfully",
        ts: now - 50_000,
      },
      {
        ref: { platform: "discord", channelId: "c1", messageId: "m3" },
        session: { platform: "discord", channelId: "c1" },
        userId: "u3",
        userName: "carol",
        text: "post deploy checklist pending",
        ts: now - 40_000,
      },
      {
        ref: { platform: "discord", channelId: "c2", messageId: "m4" },
        session: { platform: "discord", channelId: "c2" },
        userId: "u4",
        userName: "dana",
        text: "old deploy thread",
        ts: now - 3 * 86_400_000,
      },
      {
        ref: { platform: "discord", channelId: "c4", messageId: "m5" },
        session: { platform: "discord", channelId: "c4" },
        userId: "u5",
        userName: "erin",
        text: "annual archive note",
        ts: previousYearTs,
      },
    ]);

    transcriptStore.saveRequestTranscript({
      requestId: "req-surface",
      sessionId: "c1",
      requestClient: "discord",
      messages: [{ role: "assistant", content: "ignored" }],
      finalText: "deploy completed successfully",
      modelLabel: "test",
    });
    transcriptStore.linkSurfaceMessagesToRequest({
      requestId: "req-surface",
      created: [{ platform: "discord", channelId: "c1", messageId: "m2" }],
      last: { platform: "discord", channelId: "c1", messageId: "m2" },
    });

    transcriptStore.saveRequestTranscript({
      requestId: "req-orphan",
      sessionId: "c3",
      requestClient: "discord",
      messages: [{ role: "assistant", content: "ignored" }],
      finalText: "deploy retrospective summary",
      modelLabel: "test",
    });
    transcriptStore.saveRequestTranscript({
      requestId: "req-orphan",
      sessionId: "c3",
      requestClient: "discord",
      messages: [{ role: "assistant", content: "ignored" }],
      finalText: "deploy retrospective summary followup",
      modelLabel: "test",
    });

    transcriptStore.saveRequestTranscript({
      requestId: "req-github",
      sessionId: "owner/repo#12",
      requestClient: "github",
      messages: [{ role: "assistant", content: "ignored" }],
      finalText: "deploy review comment from github",
      modelLabel: "test",
    });
    transcriptStore.linkSurfaceMessagesToRequest({
      requestId: "req-github",
      created: [{ platform: "github", channelId: "owner/repo#12", messageId: "9001" }],
      last: { platform: "github", channelId: "owner/repo#12", messageId: "9001" },
    });

    const rawTool = new Discovery({ discovery: discoveryService });
    const tool = {
      list: () => rawTool.list(),
      callResult: (...args: Parameters<Discovery["call"]>) => rawTool.call(...args),
      async call(...args: Parameters<Discovery["call"]>): Promise<unknown> {
        const outcome = (await rawTool.call(...args)).match<
          { readonly value: unknown } | { readonly error: { readonly message: string } }
        >({
          ok: (value) => ({ value }),
          err: (error) => ({ error }),
        });
        if ("error" in outcome) throw new Error(outcome.error.message);
        return outcome.value;
      },
    };

    return {
      root,
      dataDir,
      now,
      tool,
      discoveryService,
      discordSearchStore,
      transcriptStore,
    };
  }

  it("pins restricted discovery to the caller and omits prompt and heartbeat sources", async () => {
    const fixture = await makeFixture();
    try {
      const result = (await fixture.tool.call(
        "discovery.search",
        { query: "deploy", sessionId: "c2", sources: ["conversation", "prompt", "heartbeat"] },
        { context: { safetyMode: "restricted", sessionId: "c1" } },
      )) as { groups: Array<{ source: string; origin?: { sessionId?: string } }> };
      expect(result.groups.length).toBeGreaterThan(0);
      for (const group of result.groups) {
        expect(group.source).toBe("conversation");
        expect(group.origin?.sessionId).toBe("c1");
      }
      expect(
        (
          await fixture.tool.callResult(
            "discovery.search",
            { query: "deploy" },
            { context: { safetyMode: "restricted" } },
          )
        ).isErr(),
      ).toBe(true);
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("skips unchanged transcript enumeration using the store change watermark", async () => {
    const fixture = await makeFixture();
    const list = spyOn(fixture.transcriptStore, "listDiscoveryRecords");
    try {
      await fixture.tool.call("discovery.search", { query: "deploy" });
      await fixture.tool.call("discovery.search", { query: "deploy" });
      expect(list).toHaveBeenCalledTimes(1);
      fixture.transcriptStore.saveRequestTranscript({
        requestId: "new-deploy",
        sessionId: "owner/repo#99",
        requestClient: "github",
        messages: [],
        finalText: "deploy watermark",
        modelLabel: "test",
      });
      await fixture.tool.call("discovery.search", { query: "deploy" });
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      list.mockRestore();
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("reads only changed transcript records and reconciles deletions and coverage changes", async () => {
    const fixture = await makeFixture();
    const list = spyOn(fixture.transcriptStore, "listDiscoveryRecords");
    const initialTime = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(initialTime + 10_000);
    const search = (query = "deploy") =>
      fixture.tool.call("discovery.search", { query, sources: ["conversation"], groupBy: "none" });
    try {
      await search();
      fixture.transcriptStore.saveRequestTranscript({
        requestId: "incremental-first",
        sessionId: "owner/repo#91",
        requestClient: "github",
        messages: [],
        finalText: "incrementalalpha",
        modelLabel: "test",
      });
      await search("incrementalalpha");
      clock.mockReturnValue(initialTime + 20_000);
      fixture.transcriptStore.saveRequestTranscript({
        requestId: "incremental-second",
        sessionId: "owner/repo#92",
        requestClient: "github",
        messages: [],
        finalText: "incrementalbeta",
        modelLabel: "test",
      });
      await search("incrementalbeta");
      expect(list.mock.calls.at(-1)?.[0]).toEqual(
        expect.arrayContaining(["incremental-first", "incremental-second"]),
      );
      expect(list.mock.calls.at(-1)?.[0]).not.toContain("req-orphan");
      const db = new Database(path.join(fixture.root, "transcripts.db"));
      try {
        db.run("DELETE FROM request_transcripts WHERE request_id = ?", ["incremental-first"]);
      } finally {
        db.close();
      }
      expect(await search("incrementalalpha")).toMatchObject({ groups: [] });
      const ref = { platform: "discord" as const, channelId: "c3", messageId: "new-coverage" };
      fixture.transcriptStore.linkSurfaceMessagesToRequest({
        requestId: "req-orphan",
        created: [ref],
        last: ref,
      });
      expect(await search("retrospective")).toMatchObject({ groups: [] });
      fixture.transcriptStore.unlinkSurfaceMessage(ref);
      expect(JSON.stringify(await search("retrospective"))).toContain("retrospective");
    } finally {
      clock.mockRestore();
      list.mockRestore();
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  function openDiscoveryWriteAudit(dbPath: string): Database {
    const db = new Database(dbPath);
    db.run(`
      CREATE TABLE discovery_write_audit (operation TEXT NOT NULL);
      CREATE TRIGGER discovery_documents_audit_insert
      AFTER INSERT ON discovery_documents
      BEGIN
        INSERT INTO discovery_write_audit(operation) VALUES ('insert');
      END;
      CREATE TRIGGER discovery_documents_audit_update
      AFTER UPDATE ON discovery_documents
      BEGIN
        INSERT INTO discovery_write_audit(operation) VALUES ('update');
      END;
      CREATE TRIGGER discovery_documents_audit_delete
      AFTER DELETE ON discovery_documents
      BEGIN
        INSERT INTO discovery_write_audit(operation) VALUES ('delete');
      END;
    `);
    return db;
  }

  function discoveryWriteAuditRows(db: Database): unknown[] {
    return db
      .query(
        "SELECT operation, COUNT(*) AS count FROM discovery_write_audit GROUP BY operation ORDER BY operation",
      )
      .all();
  }

  it("does not write discovery documents on an identical repeated search", async () => {
    const fixture = await makeFixture();

    try {
      await fixture.discoveryService.search({ query: "deploy" });
      const audit = openDiscoveryWriteAudit(path.join(fixture.root, "discovery.db"));
      try {
        const dataVersionBefore = Number(audit.query("PRAGMA data_version").values()[0]?.[0]);
        await fixture.discoveryService.search({ query: "deploy" });
        expect(discoveryWriteAuditRows(audit)).toEqual([]);
        expect(Number(audit.query("PRAGMA data_version").values()[0]?.[0])).toBe(dataVersionBefore);
      } finally {
        audit.close();
      }
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  }, 20_000);

  it("updates only the edited discovery document", async () => {
    const fixture = await makeFixture();

    try {
      const agentsPath = path.join(fixture.dataDir, "prompts", "AGENTS.md");
      await Bun.write(agentsPath, "original discovery document\n");
      await fixture.discoveryService.search({ query: "original" });
      const audit = openDiscoveryWriteAudit(path.join(fixture.root, "discovery.db"));
      try {
        await Bun.write(agentsPath, "edited discovery document\n");
        await fixture.discoveryService.search({ query: "edited" });
        expect(discoveryWriteAuditRows(audit)).toEqual([{ operation: "update", count: 1 }]);
      } finally {
        audit.close();
      }
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("deletes discovery documents removed from a source", async () => {
    const fixture = await makeFixture();

    try {
      const agentsPath = path.join(fixture.dataDir, "prompts", "AGENTS.md");
      await Bun.write(agentsPath, "removable discovery document\n");
      await fixture.discoveryService.search({ query: "removable" });
      const audit = openDiscoveryWriteAudit(path.join(fixture.root, "discovery.db"));
      try {
        await Bun.write(agentsPath, "\n");
        await fixture.discoveryService.search({ query: "removable" });
        expect(discoveryWriteAuditRows(audit)).toEqual([{ operation: "delete", count: 1 }]);
      } finally {
        audit.close();
      }
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("shares one source synchronization across concurrent searches", async () => {
    const fixture = await makeFixture();
    const audit = openDiscoveryWriteAudit(path.join(fixture.root, "discovery.db"));

    try {
      await Promise.all(
        Array.from({ length: 4 }, () => fixture.discoveryService.search({ query: "deploy" })),
      );

      const documentCount = Number(
        audit.query("SELECT COUNT(*) FROM discovery_documents").values()[0]?.[0],
      );
      expect(discoveryWriteAuditRows(audit)).toEqual([
        { operation: "insert", count: documentCount },
      ]);
    } finally {
      audit.close();
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("groups by origin, dedupes linked transcripts, and hides verbose fields by default", async () => {
    const fixture = await makeFixture();

    try {
      const result = (await fixture.tool.call("discovery.search", {
        query: "deploy",
        sources: ["conversation", "prompt", "heartbeat"],
        groupBy: "origin",
        limit: 10,
      })) as {
        meta: {
          surrounding: number;
        };
        groups: Array<{
          source: string;
          time?: string;
          score?: number;
          ts?: number;
          origin?: { kind: string; sessionId?: string; label?: string; filePath?: string };
          entries: Array<
            Array<{
              kind: string;
              text: string;
              time?: string;
              matched?: boolean;
              requestId?: string;
              author?: string;
              score?: number;
              ts?: number;
            }>
          >;
        }>;
      };

      expect(result.meta.surrounding).toBe(1);

      const conversationGroup = result.groups.find(
        (group) => group.source === "conversation" && group.origin?.sessionId === "c1",
      );
      expect(conversationGroup).toBeDefined();
      expect(conversationGroup?.origin?.label).toBe("ops");
      expect(typeof conversationGroup?.time).toBe("string");
      expect(Object.prototype.hasOwnProperty.call(conversationGroup ?? {}, "score")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(conversationGroup ?? {}, "ts")).toBe(false);
      expect(conversationGroup?.entries).toHaveLength(1);
      expect(conversationGroup?.entries[0]?.map((entry) => entry.text)).toEqual([
        "start release prep",
        "deploy completed successfully",
        "post deploy checklist pending",
      ]);
      expect(conversationGroup?.entries[0]?.[1]?.author).toBe("releaseCaptain (bob; u2)");
      expect(typeof conversationGroup?.entries[0]?.[1]?.time).toBe("string");
      expect(
        Object.prototype.hasOwnProperty.call(conversationGroup?.entries[0]?.[1] ?? {}, "score"),
      ).toBe(false);
      expect(
        Object.prototype.hasOwnProperty.call(conversationGroup?.entries[0]?.[1] ?? {}, "ts"),
      ).toBe(false);
      expect(
        (conversationGroup?.entries[0]?.filter((entry) => entry.matched).length ?? 0) >= 1,
      ).toBe(true);

      const transcriptOnlyGroup = result.groups.find(
        (group) => group.source === "conversation" && group.origin?.sessionId === "c3",
      );
      expect(transcriptOnlyGroup?.entries[0]?.[0]?.requestId).toBe("req-orphan");

      const githubTranscriptGroup = result.groups.find(
        (group) => group.source === "conversation" && group.origin?.sessionId === "owner/repo#12",
      );
      expect(githubTranscriptGroup?.entries[0]?.[0]?.requestId).toBe("req-github");

      const duplicateTranscript = result.groups.find(
        (group) =>
          group.source === "conversation" &&
          group.entries.some((window) => window.some((entry) => entry.requestId === "req-surface")),
      );
      expect(duplicateTranscript).toBeUndefined();

      const indexedConversationSources = new Database(path.join(fixture.root, "discovery.db"));
      try {
        expect(
          indexedConversationSources
            .query<{ doc_key: string; kind: string }, []>(
              `SELECT doc_key, kind
               FROM discovery_documents
               WHERE doc_key IN (
                 'conversation:surface:discord:c1:m2',
                 'conversation:transcript:discord:c1:req-surface',
                 'conversation:transcript:github:owner/repo#12:req-github'
               )
               ORDER BY doc_key`,
            )
            .all(),
        ).toEqual([
          {
            doc_key: "conversation:surface:discord:c1:m2",
            kind: "surface_message",
          },
          {
            doc_key: "conversation:transcript:github:owner/repo#12:req-github",
            kind: "transcript_request",
          },
        ]);
      } finally {
        indexedConversationSources.close();
      }

      const fileGroups = result.groups.filter((group) => group.origin?.kind === "file");
      expect(fileGroups.length).toBeGreaterThan(0);
      expect(
        fileGroups.some((group) => group.origin?.filePath?.endsWith("MEMORY.md") === true),
      ).toBe(true);
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("supports lookback windows and time ordering", async () => {
    const fixture = await makeFixture();

    try {
      const result = (await fixture.tool.call("discovery.search", {
        query: "deploy",
        sources: ["conversation"],
        orderBy: "time",
        direction: "desc",
        groupBy: "none",
        lookbackTime: "1d",
        offsetTime: 0,
        limit: 10,
        verbose: true,
      })) as {
        meta: {
          window?: {
            startTime: string;
            endTime: string;
            startTs?: number;
            endTs?: number;
          };
        };
        groups: Array<{
          ts?: number;
          time?: string;
          origin?: { sessionId?: string };
        }>;
      };

      expect(result.groups.every((group) => group.origin?.sessionId !== "c2")).toBe(true);
      expect(["c3", "owner/repo#12"]).toContain(result.groups[0]?.origin?.sessionId ?? "");
      expect(typeof result.groups[0]?.time).toBe("string");
      expect((result.groups[0]?.ts ?? 0) >= (result.groups[1]?.ts ?? 0)).toBe(true);
      expect(result.meta.window?.startTs).toBeDefined();
      expect(result.meta.window?.endTs).toBeDefined();
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("rejects invalid time windows with owned input failures", async () => {
    const fixture = await makeFixture();

    try {
      const invalidResult = await fixture.discoveryService.searchResult({
        query: "deploy",
        offsetTime: "1h",
      });
      expect(invalidResult.status).toBe("error");
      if (invalidResult.status === "error") {
        expect(invalidResult.error).toMatchObject({
          _tag: "DiscoverySearchInputError",
          field: "offsetTime",
        });
      }
      await expect(
        fixture.discoveryService.search({ query: "deploy", offsetTime: "1h" }),
      ).rejects.toMatchObject({ _tag: "DiscoverySearchInputError", field: "offsetTime" });
      await expect(
        fixture.discoveryService.search({ query: "deploy", lookbackTime: "invalid" }),
      ).rejects.toMatchObject({ _tag: "DiscoverySearchInputError", field: "lookbackTime" });
      await expect(fixture.discoveryService.search({ query: "  " })).rejects.toMatchObject({
        _tag: "DiscoverySearchInputError",
        field: "query",
      });
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("filters conversation search by platform, session, and author", async () => {
    const fixture = await makeFixture();

    try {
      const byAuthor = (await fixture.tool.call("discovery.search", {
        query: "deploy",
        sources: ["conversation", "prompt", "heartbeat"],
        authorId: "u2",
        groupBy: "origin",
        limit: 10,
      })) as {
        meta: { authorId?: string };
        groups: Array<{
          origin?: { kind: string; platform?: string; sessionId?: string };
          entries: Array<Array<{ text: string; matched?: boolean; author?: string }>>;
        }>;
      };

      expect(byAuthor.meta.authorId).toBe("u2");
      expect(byAuthor.groups).toHaveLength(1);
      expect(byAuthor.groups[0]?.origin).toMatchObject({
        kind: "session",
        platform: "discord",
        sessionId: "c1",
      });
      expect(byAuthor.groups[0]?.entries[0]?.map((entry) => entry.text)).toEqual([
        "start release prep",
        "deploy completed successfully",
        "post deploy checklist pending",
      ]);
      expect(
        byAuthor.groups[0]?.entries[0]
          ?.filter((entry) => entry.matched)
          .map((entry) => entry.author),
      ).toEqual(["releaseCaptain (bob; u2)"]);

      const byPlatform = (await fixture.tool.call("discovery.search", {
        query: "deploy",
        platform: "github",
        groupBy: "none",
        limit: 10,
      })) as {
        meta: { platform?: string };
        groups: Array<{
          origin?: { kind: string; platform?: string; sessionId?: string; filePath?: string };
        }>;
      };

      expect(byPlatform.meta.platform).toBe("github");
      expect(byPlatform.groups).toHaveLength(1);
      expect(byPlatform.groups[0]?.origin).toMatchObject({
        kind: "session",
        platform: "github",
        sessionId: "owner/repo#12",
      });

      const bySession = (await fixture.tool.call("discovery.search", {
        query: "deploy",
        sessionId: "c3",
        groupBy: "none",
        limit: 10,
      })) as {
        meta: { sessionId?: string };
        groups: Array<{
          origin?: { kind: string; platform?: string; sessionId?: string; filePath?: string };
          entries: Array<Array<{ text: string }>>;
        }>;
      };

      expect(bySession.meta.sessionId).toBe("c3");
      expect(bySession.groups).toHaveLength(1);
      expect(bySession.groups[0]?.origin).toMatchObject({
        kind: "session",
        platform: "discord",
        sessionId: "c3",
      });
      expect(bySession.groups[0]?.entries[0]?.[0]?.text).toBe(
        "deploy retrospective summary followup",
      );

      const unknownAuthor = (await fixture.tool.call("discovery.search", {
        query: "deploy",
        authorId: "missing-user",
        limit: 10,
      })) as { groups: unknown[] };

      expect(unknownAuthor.groups).toHaveLength(0);
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("applies limit after origin grouping", async () => {
    const fixture = await makeFixture();

    try {
      const result = (await fixture.tool.call("discovery.search", {
        query: "deploy",
        sources: ["conversation", "prompt", "heartbeat"],
        groupBy: "origin",
        limit: 2,
      })) as {
        groups: Array<{
          origin?: { kind: string; sessionId?: string; filePath?: string };
        }>;
      };

      expect(result.groups.length).toBe(2);
      const uniqueOrigins = new Set(
        result.groups.map(
          (group) => group.origin?.sessionId ?? group.origin?.filePath ?? "missing",
        ),
      );
      expect(uniqueOrigins.size).toBe(2);
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("accepts scalar source shorthand", async () => {
    const fixture = await makeFixture();

    try {
      const result = (await fixture.tool.call("discovery.search", {
        query: "deploy",
        sources: "conversation",
        limit: 10,
      })) as {
        meta: { sources: string[] };
        groups: Array<{ source: string }>;
      };

      expect(result.meta.sources).toEqual(["conversation"]);
      expect(result.groups.every((group) => group.source === "conversation")).toBe(true);
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("renders source array help clearly", async () => {
    const fixture = await makeFixture();

    try {
      const entry = (await fixture.tool.list()).find(
        (item) => item.callableId === "discovery.search",
      );
      expect(entry?.input?.find((line) => line.startsWith("--sources="))).toContain(
        '("conversation" | "prompt" | "heartbeat")[]',
      );
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("returns guided validation errors for invalid input", async () => {
    const fixture = await makeFixture();

    try {
      const result = await fixture.tool.callResult("discovery.search", {
        query: "deploy",
        sources: "missing",
      });
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.kind).toBe("usage");
        expect(result.error.message).toContain("discovery.search has invalid input.");
      }
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("declares query as the primary positional argument", async () => {
    const fixture = await makeFixture();

    try {
      const entry = (await fixture.tool.list()).find(
        (item) => item.callableId === "discovery.search",
      );
      expect(entry?.primaryPositional?.field).toBe("query");
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("includes the year in formatted time for non-current-year hits", async () => {
    const fixture = await makeFixture();

    try {
      const result = (await fixture.tool.call("discovery.search", {
        query: "annual archive note",
        sources: ["conversation"],
        groupBy: "none",
        limit: 1,
      })) as {
        groups: Array<{
          entries: Array<Array<{ time?: string }>>;
        }>;
      };

      expect(result.groups[0]?.entries[0]?.[0]?.time).toContain(
        String(new Date().getFullYear() - 1),
      );
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("merges adjacent, overlapping, and disjoint conversation windows using keyset lookup", async () => {
    const fixture = await makeFixture();
    const base = fixture.now - 10_000;
    fixture.discordSearchStore.upsertMessages(
      [
        ["w0", "context zero"],
        ["w1", "windowneedle one"],
        ["w2", "windowneedle two"],
        ["w3", "middle gap"],
        ["w4", "windowneedle four"],
        ["w5", "bridge five"],
        ["w6", "bridge six"],
        ["w7", "bridge seven"],
        ["w8", "windowneedle eight"],
        ["w9", "tail nine"],
      ].map(([messageId, text], index) => ({
        ref: { platform: "discord" as const, channelId: "c-win", messageId: messageId! },
        session: { platform: "discord" as const, channelId: "c-win" },
        userId: "u1",
        userName: "alice",
        text: text!,
        ts: base + index * 100,
      })),
    );

    try {
      // surrounding=1: w1/w2/w4 merge into [w0..w5], w8 stays separate [w7..w9]
      const withSurrounding = (await fixture.tool.call("discovery.search", {
        query: "windowneedle",
        sources: ["conversation"],
        sessionId: "c-win",
        groupBy: "origin",
        surrounding: 1,
      })) as {
        groups: Array<{ entries: Array<Array<{ messageId?: string; matched?: boolean }>> }>;
      };
      expect(withSurrounding.groups).toHaveLength(1);
      expect(
        withSurrounding.groups[0]!.entries.map((window) => window.map((entry) => entry.messageId)),
      ).toEqual([
        ["w0", "w1", "w2", "w3", "w4", "w5"],
        ["w7", "w8", "w9"],
      ]);

      // surrounding=0: adjacent w1+w2 merge into [w1, w2]; w4 and w8 stay separate
      const zeroSurrounding = (await fixture.tool.call("discovery.search", {
        query: "windowneedle",
        sources: ["conversation"],
        sessionId: "c-win",
        groupBy: "origin",
        surrounding: 0,
      })) as { groups: Array<{ entries: Array<Array<{ messageId?: string }>> }> };
      expect(
        zeroSurrounding.groups[0]!.entries.map((window) => window.map((entry) => entry.messageId)),
      ).toEqual([["w1", "w2"], ["w4"], ["w8"]]);
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("skips unchanged Discord syncs, handles binary tie-breaks, recovers missing files, and reconciles restarts", async () => {
    const fixture = await makeFixture();
    const listSpy = spyOn(fixture.discordSearchStore, "listMessagesForDiscovery");
    try {
      await fixture.discoveryService.search({ query: "deploy", sources: ["conversation"] });
      expect(listSpy).toHaveBeenCalledTimes(1);

      await fixture.discoveryService.search({ query: "deploy", sources: ["conversation"] });
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Tied timestamps with uppercase/lowercase doc keys sort in SQLite BINARY order (A, B, a)
      const tiedTs = fixture.now - 5_000;
      fixture.discordSearchStore.upsertMessages(
        ["A", "B", "a"].map((messageId) => ({
          ref: { platform: "discord" as const, channelId: "c-tied", messageId },
          session: { platform: "discord" as const, channelId: "c-tied" },
          userId: "u1",
          userName: "alice",
          text: `tiedbinaryneedle ${messageId}`,
          ts: tiedTs,
        })),
      );
      const tiedResult = (await fixture.tool.call("discovery.search", {
        query: "tiedbinaryneedle",
        sources: ["conversation"],
        sessionId: "c-tied",
        groupBy: "origin",
        surrounding: 0,
      })) as { groups: Array<{ entries: Array<Array<{ messageId?: string }>> }> };
      expect(
        tiedResult.groups[0]!.entries.map((window) => window.map((entry) => entry.messageId)),
      ).toEqual([["A", "B", "a"]]);

      await fs.rm(path.join(fixture.dataDir, "prompts", "AGENTS.md"));
      await fs.rm(path.join(fixture.dataDir, "prompts", "heartbeat", "WORK.md"));
      await expect(fixture.discoveryService.search({ query: "deploy" })).resolves.toBeDefined();
      expect(await fs.exists(path.join(fixture.dataDir, "prompts", "heartbeat", "WORK.md"))).toBe(
        true,
      );

      // Failed transcript and prompt index writes must not publish stale caches before commit
      const memoryPath = path.join(fixture.dataDir, "prompts", "MEMORY.md");
      const failDb = new Database(path.join(fixture.root, "discovery.db"));
      try {
        fixture.transcriptStore.saveRequestTranscript({
          requestId: "req-retry",
          sessionId: "owner/repo#303",
          requestClient: "github",
          messages: [],
          finalText: "retryabletranscriptchange",
          modelLabel: "test",
        });
        failDb.run(`
          CREATE TRIGGER fail_transcript_writes
          BEFORE INSERT ON discovery_documents
          WHEN new.kind = 'transcript_request'
          BEGIN
            SELECT RAISE(ABORT, 'injected transcript write failure');
          END;
        `);
        expect(
          (await fixture.discoveryService.searchResult({ query: "retryabletranscriptchange" }))
            .status,
        ).toBe("error");
        failDb.run("DROP TRIGGER fail_transcript_writes");

        expect(
          (await fixture.discoveryService.search({ query: "retryabletranscriptchange" })).groups
            .length,
        ).toBeGreaterThan(0);

        await Bun.write(memoryPath, "# Memory\n\nretryablepromptchange\n");
        failDb.run(`
          CREATE TRIGGER fail_prompt_writes
          BEFORE INSERT ON discovery_documents
          WHEN new.source = 'prompt'
          BEGIN
            SELECT RAISE(ABORT, 'injected prompt write failure');
          END;
        `);
        expect(
          (await fixture.discoveryService.searchResult({ query: "retryablepromptchange" })).status,
        ).toBe("error");
        failDb.run("DROP TRIGGER fail_prompt_writes");
      } finally {
        failDb.close();
      }
      expect(
        (await fixture.discoveryService.search({ query: "retryablepromptchange" })).groups.length,
      ).toBeGreaterThan(0);

      const sameTs = fixture.now + 50_000;
      const clock = spyOn(Date, "now").mockReturnValue(sameTs);
      try {
        fixture.transcriptStore.saveRequestTranscript({
          requestId: "req-move",
          sessionId: "owner/repo#101",
          requestClient: "github",
          messages: [],
          finalText: "samemillismove",
          modelLabel: "test",
        });
        const beforeMove = await fixture.discoveryService.search({
          query: "samemillismove",
          sources: ["conversation"],
          groupBy: "none",
        });
        expect(beforeMove.groups[0]?.origin).toMatchObject({ sessionId: "owner/repo#101" });

        fixture.transcriptStore.saveRequestTranscript({
          requestId: "req-move",
          sessionId: "owner/repo#202",
          requestClient: "github",
          messages: [],
          finalText: "samemillismove",
          modelLabel: "test",
        });
        const afterMove = await fixture.discoveryService.search({
          query: "samemillismove",
          sources: ["conversation"],
          groupBy: "none",
        });
        expect(afterMove.groups).toHaveLength(1);
        expect(afterMove.groups[0]?.origin).toMatchObject({ sessionId: "owner/repo#202" });
      } finally {
        clock.mockRestore();
      }

      // Simulate restart with a tombstone written at an older clock timestamp
      const clockBack = spyOn(Date, "now").mockReturnValue(1_000);
      try {
        fixture.discordSearchStore.markDeleted({
          channelId: "c-tied",
          messageId: "A",
        });
      } finally {
        clockBack.mockRestore();
      }
      fixture.discoveryService.close();
      const restarted = new DiscoveryService({
        dbPath: path.join(fixture.root, "discovery.db"),
        dataDir: fixture.dataDir,
        discordSearchStore: fixture.discordSearchStore,
        transcriptStore: fixture.transcriptStore,
      });
      try {
        const afterRestart = await restarted.search({
          query: "tiedbinaryneedle",
          sources: ["conversation"],
          sessionId: "c-tied",
          groupBy: "origin",
          surrounding: 0,
        });
        expect(
          afterRestart.groups[0]?.entries
            .flat()
            .map((entry) => (entry.kind === "message" ? entry.messageId : undefined)),
        ).toEqual(["B", "a"]);
      } finally {
        restarted.close();
      }
    } finally {
      listSpy.mockRestore();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  function makeMessages(count: number, text = "bulkneedle") {
    return Array.from({ length: count }, (_, index) => ({
      ref: { platform: "discord" as const, channelId: "c-bulk", messageId: `b${1000 + index}` },
      session: { platform: "discord" as const, channelId: "c-bulk" },
      userId: "u1",
      userName: "alice",
      text: `${text} ${index}`,
      ts: 1_700_000_000_000 + index,
    }));
  }

  function saveTranscript(store: SqliteTranscriptStore, requestId: string, finalText: string) {
    store.saveRequestTranscript({
      requestId,
      sessionId: "owner/repo#7",
      requestClient: "github",
      messages: [],
      finalText,
      modelLabel: "test",
    });
  }

  function countDocuments(db: Database, prefix: string): number {
    return db
      .query<{ count: number }, [string, string]>(
        "SELECT COUNT(*) AS count FROM discovery_documents WHERE substr(doc_key, 1, length(?)) = ?",
      )
      .get(prefix, prefix)!.count;
  }

  /** Runs `onTurn` in every turn of the event loop until `work` ends. */
  async function watchTurns<T>(work: Promise<T>, onTurn: () => void): Promise<T> {
    let running = true;
    const turn = () => {
      if (!running) return;
      onTurn();
      setImmediate(turn);
    };
    setImmediate(turn);
    return await work.finally(() => {
      running = false;
    });
  }

  it("finds Chinese, Japanese, and Korean words inside a sentence", async () => {
    const fixture = await makeFixture();
    try {
      const texts = [
        "部署伺服器到正式環境的 release 流程",
        "データベースの移行を確認する",
        "서버를 배포했습니다",
        "使用率50%以上_警告",
        "使用率50個以上的警告",
      ];
      const [zh, ja, ko, escaped] = texts;
      fixture.discordSearchStore.upsertMessages(
        makeMessages(texts.length).map((message, index) => ({
          ...message,
          text: texts[index]!,
          userId: index === 0 ? "u2" : "u1",
        })),
      );
      saveTranscript(fixture.transcriptStore, "zh", "自動部署完成");
      await Bun.write(path.join(fixture.dataDir, "prompts", "MEMORY.md"), "# 備忘\n\n部署前先備份");

      const find = async (
        query: string,
        filters: Omit<DiscoverySearchInput, "query"> = { sources: ["conversation"] },
      ) =>
        (await fixture.discoveryService.search({ query, groupBy: "none", ...filters })).groups.map(
          (group) => group.entries[0]?.[0]?.text,
        );
      expect(await find("部署", {})).toEqual(["自動部署完成", "部署前先備份", zh]);
      expect(await find("部署", { sources: ["prompt"] })).toEqual(["部署前先備份"]);
      expect(await find("部署", { platform: "discord", sessionId: "c-bulk" })).toEqual([zh]);
      expect(await find("部署", { authorId: "u1" })).toEqual([]);
      expect(await find("部署", { lookbackTime: "1h" })).toHaveLength(2);
      expect(await find("部署", { limit: 1 })).toHaveLength(1);
      expect(await find("「正式環境」 部署？")).toEqual([zh]);
      expect(await find("移行")).toEqual([ja]);
      expect(await find("배포")).toEqual([ko]);
      expect(await find("部署 release")).toEqual([zh]);
      expect(await find("部署 rollback")).toEqual([]);
      expect(await find("測試 release")).toEqual([]);
      expect(await find("使用率50%以上")).toEqual([escaped]);
      expect(await find("以上_警告")).toEqual([escaped]);
    } finally {
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("lets other work run while the first search copies a large history", async () => {
    const fixture = await makeFixture();
    const index = new Database(path.join(fixture.root, "discovery.db"));
    const filePath = path.join(fixture.dataDir, "prompts", "heartbeat", "archive", "large.md");
    try {
      fixture.discordSearchStore.upsertMessages(makeMessages(900));
      for (let request = 0; request < 900; request += 1) {
        saveTranscript(fixture.transcriptStore, `bulk-${request}`, `bulkrun ${request}`);
      }
      await Bun.write(filePath, Array.from({ length: 900 }, (_, i) => `block ${i}`).join("\n\n"));

      let indexed = 0;
      let largestStep = 0;
      const note = () => {
        const count = countDocuments(index, "");
        largestStep = Math.max(largestStep, Math.abs(count - indexed));
        indexed = count;
      };
      await watchTurns(fixture.discoveryService.search({ query: "deploy" }), note);
      note();
      expect(countDocuments(index, "conversation:surface:discord:c-bulk:")).toBe(900);
      expect(countDocuments(index, "conversation:transcript:github:owner/repo#7:")).toBe(900);
      expect(countDocuments(index, `heartbeat:file:${filePath}:`)).toBe(900);
      expect(largestStep).toBeLessThanOrEqual(500);

      await fs.rm(filePath);
      await watchTurns(fixture.discoveryService.search({ query: "deploy" }), note);
      note();
      expect(countDocuments(index, `heartbeat:file:${filePath}:`)).toBe(0);
      expect(largestStep).toBeLessThanOrEqual(500);
    } finally {
      index.close();
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("finds messages, transcripts, and files that change while the first search copies them", async () => {
    const fixture = await makeFixture();
    const index = new Database(path.join(fixture.root, "discovery.db"));
    const filePath = path.join(fixture.dataDir, "prompts", "heartbeat", "archive", "large.md");
    const copyTime = Date.now() + 60_000;
    const clock = spyOn(Date, "now").mockReturnValue(copyTime);
    const matches = async (query: string) =>
      (await fixture.discoveryService.search({ query, groupBy: "none" })).groups.length;
    try {
      const messages = makeMessages(900);
      fixture.discordSearchStore.upsertMessages(messages);
      for (let request = 0; request < 900; request += 1) {
        saveTranscript(fixture.transcriptStore, `bulk-${1000 + request}`, `bulkrun ${request}`);
      }
      await Bun.write(filePath, Array.from({ length: 900 }, (_, i) => `block ${i}`).join("\n\n"));

      const changes: Array<{ indexedPrefix: string; change: () => void }> = [
        {
          indexedPrefix: "conversation:surface:discord:c-bulk:",
          change: () => {
            fixture.discordSearchStore.upsertMessages([
              { ...messages[0]!, text: "changedmessage in the same millisecond" },
            ]);
            clock.mockReturnValue(copyTime + 1);
            fixture.discordSearchStore.upsertMessages([
              { ...messages[1]!, text: "latermessage in the next millisecond" },
            ]);
          },
        },
        {
          indexedPrefix: "conversation:transcript:github:owner/repo#7:",
          change: () => saveTranscript(fixture.transcriptStore, "bulk-1000", "changedtranscript"),
        },
        {
          indexedPrefix: `heartbeat:file:${filePath}:`,
          change: () => writeFileSync(filePath, "changedfile"),
        },
      ];
      const indexedAtChange: number[] = [];
      await watchTurns(fixture.discoveryService.search({ query: "deploy" }), () => {
        const next = changes[0];
        const indexed = next ? countDocuments(index, next.indexedPrefix) : 0;
        if (!next || indexed === 0) return;
        changes.shift();
        indexedAtChange.push(indexed);
        next.change();
      });
      expect(indexedAtChange).toHaveLength(3);
      for (const indexed of indexedAtChange) expect(indexed).toBeLessThan(900);
      expect(countDocuments(index, "conversation:surface:discord:c-bulk:")).toBe(900);

      for (const query of ["changedmessage", "latermessage", "changedtranscript", "changedfile"]) {
        expect(await matches(query)).toBe(1);
      }
      expect(countDocuments(index, `heartbeat:file:${filePath}:`)).toBe(1);
    } finally {
      clock.mockRestore();
      index.close();
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("syncs again for a search that arrives while an older sync runs", async () => {
    const fixture = await makeFixture();
    const index = new Database(path.join(fixture.root, "discovery.db"));
    try {
      saveTranscript(fixture.transcriptStore, "bulk", "bulkrun");
      let second: Promise<number> | undefined;
      await watchTurns(fixture.discoveryService.search({ query: "deploy" }), () => {
        if (second || countDocuments(index, "conversation:transcript:") === 0) return;
        fixture.discordSearchStore.upsertMessages(makeMessages(1, "arrivedneedle"));
        second = fixture.discoveryService
          .search({ query: "arrivedneedle", groupBy: "none" })
          .then((result) => result.groups.length);
      });
      expect(second).toBeDefined();
      expect(await second).toBe(1);
    } finally {
      index.close();
      fixture.discoveryService.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });

  it("continues an interrupted first copy, and reads only new changes after a restart", async () => {
    const fixture = await makeFixture();
    const index = new Database(path.join(fixture.root, "discovery.db"));
    const listRecords = spyOn(fixture.transcriptStore, "listDiscoveryRecords");
    const startTime = Date.now() + 60_000;
    const clock = spyOn(Date, "now").mockReturnValue(startTime);
    let readMessages = 0;
    const listAll = fixture.discordSearchStore.listMessagesForDiscovery.bind(
      fixture.discordSearchStore,
    );
    const listMessages = spyOn(
      fixture.discordSearchStore,
      "listMessagesForDiscovery",
    ).mockImplementation((input) => {
      const messages = listAll(input);
      readMessages += messages.length;
      return messages;
    });
    const restart = () =>
      new DiscoveryService({
        dbPath: path.join(fixture.root, "discovery.db"),
        dataDir: fixture.dataDir,
        discordSearchStore: fixture.discordSearchStore,
        transcriptStore: fixture.transcriptStore,
      });
    let service = fixture.discoveryService;
    try {
      makeMessages(900).forEach((message, position) => {
        clock.mockReturnValue(startTime + position);
        fixture.discordSearchStore.upsertMessages([message]);
      });
      saveTranscript(fixture.transcriptStore, "removed", "removedtranscript");
      clock.mockReturnValue(startTime + 2_000);
      saveTranscript(fixture.transcriptStore, "newest", "newesttranscript");

      index.run(`
        CREATE TRIGGER fail_copy BEFORE INSERT ON discovery_documents
        WHEN new.message_id = 'b1600'
        BEGIN
          SELECT RAISE(ABORT, 'injected copy failure');
        END;
      `);
      expect((await service.searchResult({ query: "deploy" })).status).toBe("error");
      expect(countDocuments(index, "conversation:surface:")).toBe(500);
      index.run("DROP TRIGGER fail_copy");
      service.close();

      readMessages = 0;
      service = restart();
      await service.search({ query: "deploy" });
      expect(countDocuments(index, "conversation:surface:discord:c-bulk:")).toBe(900);
      expect(readMessages).toBeLessThan(500);
      service.close();

      const source = new Database(path.join(fixture.root, "transcripts.db"));
      source.run("DELETE FROM request_transcripts WHERE request_id = 'removed'");
      source.close();
      readMessages = 0;
      listRecords.mockClear();
      service = restart();
      await service.search({ query: "deploy" });
      expect(readMessages).toBe(1);
      expect(listRecords.mock.calls).toEqual([[["newest"]]]);
      expect(countDocuments(index, "conversation:transcript:github:owner/repo#7:")).toBe(1);
    } finally {
      clock.mockRestore();
      listMessages.mockRestore();
      listRecords.mockRestore();
      index.close();
      service.close();
      fixture.discordSearchStore.close();
      fixture.transcriptStore.close();
    }
  });
});
