import { openAIRequestCodec } from "@stanley2058/lilac-agent/adapters/openai-responses/input";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { type ModelMessage } from "ai";
import { Result } from "better-result";
import type { ClaudeNativeSessionStart } from "@stanley2058/lilac-claude-code-bridge";
import {
  buildCoreLineageManifestV2,
  createCorePrimaryLineageFreshOnlyV2,
  type CoreLineageManifestV2,
  type CorePrimaryLineageV2,
} from "@stanley2058/lilac-event-bus";

import {
  createCorePrimaryClaudeRuntime,
  prepareCorePrimaryHistoryView,
  selectCorePrimaryClaudePrefix,
  shouldReplayCorePrimaryHistory,
} from "../../src/agent/core-primary-continuation";
import { migratedTranscriptDb } from "../../../../packages/transcript/tests/helpers/migrated-transcript-db";
import {
  CORE_SURFACE_PROJECTION_FORMAT_VERSION,
  SqliteTranscriptStore,
  TranscriptStoreSqliteDriverFailure,
  type CorePrimaryClaudeSessionBinding,
} from "@stanley2058/lilac-transcript/transcript-store";
import { projectStoredMessagesV1 } from "@stanley2058/lilac-transcript/stored-message-materialization";
import { hashCanonicalStoredMessagesV2 } from "@stanley2058/lilac-transcript/transcript-persistence-codec";
import { fakeMaterializedRun, prepareContext } from "./claude-continuation-test-support";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function createStore(dbPath?: string) {
  if (dbPath) return new SqliteTranscriptStore(migratedTranscriptDb(dbPath));
  const directory = await mkdtemp(path.join(tmpdir(), "core-primary-continuation-"));
  directories.push(directory);
  return new SqliteTranscriptStore(migratedTranscriptDb(path.join(directory, "transcripts.db")));
}

function syntheticSegment(
  source: string,
  messages: readonly ModelMessage[],
  canonicalMessages = projectStoredMessagesV1(messages).unwrap(),
) {
  const storedMessages = canonicalMessages;
  return {
    atoms: [
      {
        kind: "synthetic" as const,
        source,
        messageDigest: hashCanonicalStoredMessagesV2(storedMessages).unwrap().hash,
      },
    ],
    canonicalMessages: storedMessages,
  };
}

function bindingFor(manifest: CoreLineageManifestV2): CorePrimaryClaudeSessionBinding {
  const segment = manifest.segments[0]!;
  return {
    bindingProtocolVersion: 1,
    providerId: "claude-code",
    providerFamily: "claude-code",
    requestClient: "discord",
    lilacSessionId: "channel",
    terminalRequestId: "terminal",
    lineageVersion: 2,
    atomCount: segment.cumulativeAtomCount,
    prefixDigest: segment.cumulativePrefixDigest,
    canonicalMessageCount: segment.canonicalEnd,
    executionScopeHashVersion: 1,
    executionScopeHash: "scope",
    claudeSessionId: crypto.randomUUID(),
    nativeCwd: "/workspace",
    nativeLastModified: 50,
    nativeContextTokens: 100,
    nativeContextMaxTokens: 1_000,
    lastModelSpecifier: "claude-code/sonnet",
    lastReasoning: "medium",
    revision: 1,
    updatedAt: 1,
  };
}

describe("Core primary Claude continuation", () => {
  it("recovers beside a crash-left uncertain attempt", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "core-primary-continuation-recovery-"));
    directories.push(directory);
    const dbPath = path.join(directory, "transcripts.db");
    const sessionId = "durable-recovery-channel";
    const requestId = "durable-recovery";
    const messages = [{ role: "user", content: "recover" }] satisfies ModelMessage[];
    const lineage = buildCoreLineageManifestV2([
      syntheticSegment("durable-recovery", messages),
    ]).unwrap();
    const firstStore = await createStore(dbPath);
    const firstRuntime = createCorePrimaryClaudeRuntime({
      store: firstStore,
      sessionId,
      requestId,
      providerId: "claude-code",
      modelSpecifier: "claude-code/sonnet",
      reasoning: "medium",
      executionScopeHash: "scope",
      executionCwd: "/workspace",
      getLineage: () => lineage,
      materialize: async (start) => fakeMaterializedRun(start),
    }).unwrap();
    await firstRuntime.prepareModelCall(prepareContext(messages));
    expect(
      firstStore.getCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
        requestId,
        attemptIndex: 0,
      })?.state,
    ).toBe("active");
    firstStore.close();

    const diagnostics: Array<{ event: string; detail: Readonly<Record<string, unknown>> }> = [];
    const recoveredStore = await createStore(dbPath);
    const recoveredRuntime = createCorePrimaryClaudeRuntime({
      store: recoveredStore,
      sessionId,
      requestId,
      providerId: "claude-code",
      modelSpecifier: "claude-code/sonnet",
      reasoning: "medium",
      executionScopeHash: "scope",
      executionCwd: "/workspace",
      getLineage: () => lineage,
      materialize: async (start) => fakeMaterializedRun(start),
      onDiagnostic: (event, detail) => diagnostics.push({ event, detail }),
    }).unwrap();
    await recoveredRuntime.prepareModelCall(prepareContext(messages));

    expect(
      recoveredStore.getCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
        requestId,
        attemptIndex: 0,
      })?.state,
    ).toBe("uncertain");
    expect(
      recoveredStore.getCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
        requestId,
        attemptIndex: 2,
      })?.state,
    ).toBe("active");
    expect(
      diagnostics.find((entry) => entry.event === "attempt-materialized")?.detail.attemptIndex,
    ).toBe(2);

    recoveredRuntime.markTerminalFailure(false);
    await recoveredRuntime.retireAtRunEnd();
    recoveredStore.close();
  });

  it("selects only the exact ordered complete segment boundary", () => {
    const first = [{ role: "user", content: "one" }] satisfies ModelMessage[];
    const second = [{ role: "assistant", content: "two" }] satisfies ModelMessage[];
    const current = [{ role: "user", content: "three" }] satisfies ModelMessage[];
    const manifest = buildCoreLineageManifestV2([
      syntheticSegment("one", first),
      syntheticSegment("two", second),
      syntheticSegment("three", current),
    ]).unwrap();
    const binding = bindingFor(
      buildCoreLineageManifestV2([
        syntheticSegment("one", first),
        syntheticSegment("two", second),
      ]).unwrap(),
    );
    const exactBinding = {
      ...binding,
      atomCount: manifest.segments[1]!.cumulativeAtomCount,
      prefixDigest: manifest.segments[1]!.cumulativePrefixDigest,
      canonicalMessageCount: manifest.segments[1]!.canonicalEnd,
    };
    expect(
      selectCorePrimaryClaudePrefix({
        lineage: manifest,
        canonicalMessages: [...first, ...second, ...current],
        binding: exactBinding,
        executionScopeHash: "scope",
        executionCwd: "/workspace",
      }),
    ).toEqual({ mode: "fork", canonicalEnd: 2 });

    const mismatches = [
      { binding: { ...exactBinding, atomCount: 99 }, reason: "atom-count-unreachable" },
      {
        binding: { ...exactBinding, prefixDigest: "00".repeat(32) },
        reason: "prefix-digest-mismatch",
      },
      {
        binding: { ...exactBinding, canonicalMessageCount: 1 },
        reason: "canonical-count-mismatch",
      },
      {
        binding: { ...exactBinding, executionScopeHash: "other" },
        reason: "scope-mismatch",
      },
      { binding: { ...exactBinding, nativeCwd: "/other" }, reason: "native-cwd-mismatch" },
    ] as const;
    for (const mismatch of mismatches) {
      expect(
        selectCorePrimaryClaudePrefix({
          lineage: manifest,
          canonicalMessages: [...first, ...second, ...current],
          binding: mismatch.binding,
          executionScopeHash: "scope",
          executionCwd: "/workspace",
        }),
      ).toEqual({ mode: "fresh", reason: mismatch.reason });
    }
    const changedHistories = [
      { change: "reorder", history: [second, first, current], reason: "prefix-digest-mismatch" },
      { change: "delete", history: [second, current], reason: "prefix-digest-mismatch" },
      { change: "window", history: [current], reason: "atom-count-unreachable" },
    ] as const;
    for (const { change, history, reason } of changedHistories) {
      expect(
        selectCorePrimaryClaudePrefix({
          lineage: buildCoreLineageManifestV2(
            history.map((messages) => syntheticSegment(messages[0]!.content, messages)),
          ).unwrap(),
          canonicalMessages: history.flat(),
          binding: exactBinding,
          executionScopeHash: "scope",
          executionCwd: "/workspace",
        }),
        change,
      ).toEqual({ mode: "fresh", reason });
    }
    expect(
      selectCorePrimaryClaudePrefix({
        lineage: manifest,
        canonicalMessages: [...first, ...second],
        binding: exactBinding,
        executionScopeHash: "scope",
        executionCwd: "/workspace",
      }),
    ).toEqual({ mode: "fresh", reason: "canonical-alignment-mismatch" });
    expect(
      selectCorePrimaryClaudePrefix({
        lineage: createCorePrimaryLineageFreshOnlyV2("malformed-manifest").unwrap(),
        canonicalMessages: current,
        binding: exactBinding,
        executionScopeHash: "scope",
        executionCwd: "/workspace",
      }),
    ).toEqual({ mode: "fresh", reason: "fresh-only" });
  });

  it("uses parallel stored resource identity for exact prefix selection", () => {
    const historicalStored = projectStoredMessagesV1([
      {
        role: "user",
        content: [
          {
            type: "resource",
            uri: "resource://r1_00000000000000000000000000000001",
            filename: "image.png",
            mediaType: "image/png",
          },
        ],
      },
    ]).unwrap();
    const historicalProvider = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: '[attachment uri="resource://r1_00000000000000000000000000000001" filename="image.png" mime="image/png"]',
          },
          {
            type: "file",
            data: new Uint8Array([1, 2, 3]),
            mediaType: "image/png",
            filename: "image.png",
          },
        ],
      },
    ] satisfies ModelMessage[];
    const current = [{ role: "user", content: "current" }] satisfies ModelMessage[];
    const manifest = buildCoreLineageManifestV2([
      syntheticSegment("resource", historicalProvider, historicalStored),
      syntheticSegment("current", current),
    ]).unwrap();
    const binding = {
      ...bindingFor(
        buildCoreLineageManifestV2([
          syntheticSegment("resource", historicalProvider, historicalStored),
        ]).unwrap(),
      ),
      atomCount: manifest.segments[0]!.cumulativeAtomCount,
      prefixDigest: manifest.segments[0]!.cumulativePrefixDigest,
      canonicalMessageCount: manifest.segments[0]!.canonicalEnd,
    };

    expect(
      selectCorePrimaryClaudePrefix({
        lineage: manifest,
        canonicalMessages: [...historicalProvider, ...current],
        canonicalStoredMessages: [
          ...historicalStored,
          ...projectStoredMessagesV1(current).unwrap(),
        ],
        binding,
        executionScopeHash: "scope",
        executionCwd: "/workspace",
      }),
    ).toEqual({ mode: "fork", canonicalEnd: 1 });
    expect(
      selectCorePrimaryClaudePrefix({
        lineage: manifest,
        canonicalMessages: [...historicalProvider, ...current],
        binding,
        executionScopeHash: "scope",
        executionCwd: "/workspace",
      }).mode,
    ).toBe("fresh");
  });

  it("text-lowers mixed history while preserving every trailing current segment", async () => {
    const store = await createStore();
    const historical = [
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer" },
    ] satisfies ModelMessage[];
    const firstCurrent = [
      {
        role: "user",
        content: [
          { type: "text", text: "new question" },
          { type: "file", data: new Uint8Array([1]), mediaType: "image/png" },
        ],
      },
    ] satisfies ModelMessage[];
    const secondCurrent = [
      { role: "user", content: "another current message" },
    ] satisfies ModelMessage[];
    const firstCurrentStored = projectStoredMessagesV1([
      {
        role: "user",
        content: [
          { type: "text", text: "new question" },
          {
            type: "blob",
            blob: {
              version: 1,
              objectId: `b1_${"11".repeat(16)}`,
              sha256: "22".repeat(32),
              byteLength: 1,
            },
            mediaType: "image/png",
          },
        ],
      },
    ]).unwrap();
    const lineage = buildCoreLineageManifestV2(
      [
        {
          atoms: [
            {
              kind: "request",
              requestId: "old",
              transcriptDigest: "11".repeat(32),
              providerFamily: "ai-sdk",
              containsCrossFamilyTurns: false,
            },
          ],
          requestSource: {
            aliases: [
              {
                requestClient: "discord",
                surfaceId: "discord:channel",
                sessionId: "channel",
                messageId: "old-output",
              },
            ],
          },
          canonicalMessages: historical,
        },
        syntheticSegment("current-one", firstCurrent, firstCurrentStored),
        syntheticSegment("current-two", secondCurrent),
      ],
      { currentSegmentIndex: 1 },
    ).unwrap();
    expect(
      shouldReplayCorePrimaryHistory({
        lineage,
        canonicalMessages: historical,
        historicalEnd: historical.length,
        store,
        targetFamily: "claude-code",
      }),
    ).toBe(true);
    const returningToAi = buildCoreLineageManifestV2(
      [
        {
          ...lineage.segments[0]!,
          atoms: [
            {
              kind: "request",
              requestId: "claude-turn",
              transcriptDigest: "22".repeat(32),
              providerFamily: "claude-code",
              containsCrossFamilyTurns: true,
            },
          ],
        },
        syntheticSegment("current-return", firstCurrent, firstCurrentStored),
        syntheticSegment("current-return-two", secondCurrent),
      ],
      { currentSegmentIndex: 1 },
    ).unwrap();
    expect(
      shouldReplayCorePrimaryHistory({
        lineage: returningToAi,
        canonicalMessages: historical,
        historicalEnd: historical.length,
        store,
        targetFamily: "ai-sdk",
      }),
    ).toBe(true);
    const prepared = prepareCorePrimaryHistoryView({
      canonicalMessages: [...historical, ...firstCurrent, ...secondCurrent],
      lineage,
      replayHistoricalPrefix: true,
      targetFamily: "claude-code",
    });
    expect(prepared.slice(0, 1).every((message) => typeof message.content === "string")).toBe(true);
    expect(prepared.slice(1)).toEqual([...firstCurrent, ...secondCurrent]);

    const historicalSuffix = prepareCorePrimaryHistoryView({
      canonicalMessages: historical.slice(1),
      lineage,
      replayHistoricalPrefix: true,
      targetFamily: "claude-code",
      canonicalStartIndex: 1,
    });
    expect(historicalSuffix.every((message) => typeof message.content === "string")).toBe(true);

    const currentSuffix = prepareCorePrimaryHistoryView({
      canonicalMessages: [...firstCurrent, ...secondCurrent],
      lineage,
      replayHistoricalPrefix: true,
      targetFamily: "claude-code",
      canonicalStartIndex: historical.length,
    });
    expect(currentSuffix).toEqual([...firstCurrent, ...secondCurrent]);
    store.close();
  });

  it("keeps a trailing completed tool exchange structural when replay covers the full history", () => {
    const messages = [
      { role: "user", content: "run lint" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "lint-call",
            toolName: "bash",
            input: { command: "bun run lint" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "lint-call",
            toolName: "bash",
            output: { type: "error-text", value: "lint failed" },
          },
        ],
      },
    ] satisfies ModelMessage[];
    const lineage = createCorePrimaryLineageFreshOnlyV2(
      "deferred-result-insertion",
      messages.length,
    ).unwrap();

    const prepared = prepareCorePrimaryHistoryView({
      canonicalMessages: messages,
      lineage,
      replayHistoricalPrefix: true,
      targetFamily: "ai-sdk",
    });

    expect(prepared.slice(-2)).toEqual(messages.slice(-2));
    expect(prepared.at(-1)?.role).toBe("tool");
  });

  it.each([
    ["before the first result", 2],
    ["between parallel results", 3],
  ] as const)("keeps a completed tool exchange structural when replay ends %s", (_, end) => {
    const messages = [
      { role: "user", content: "run checks" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "lint-call",
            toolName: "bash",
            input: { command: "bun run lint" },
          },
          {
            type: "tool-call",
            toolCallId: "test-call",
            toolName: "bash",
            input: { command: "bun test" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "lint-call",
            toolName: "bash",
            output: { type: "text", value: "lint passed" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "test-call",
            toolName: "bash",
            output: { type: "text", value: "tests passed" },
          },
        ],
      },
      { role: "user", content: "focus on the failures" },
    ] satisfies ModelMessage[];
    const lineage = createCorePrimaryLineageFreshOnlyV2("steering-transform", end).unwrap();

    const prepared = prepareCorePrimaryHistoryView({
      canonicalMessages: messages,
      lineage,
      replayHistoricalPrefix: true,
      targetFamily: "ai-sdk",
    });

    expect(prepared.slice(1)).toEqual(messages.slice(1));
    expect(typeof prepared[0]?.content).toBe("string");
  });

  it("promotes mixed fresh history without output IDs, then exact-forks only after reachability", async () => {
    const store = await createStore();
    const starts: ClaudeNativeSessionStart[] = [];
    const diagnostics: Array<{ event: string; detail: Readonly<Record<string, unknown>> }> = [];
    const sessionId = "channel";
    const firstInput = [{ role: "user", content: "first" }] satisfies ModelMessage[];
    const firstManifest = buildCoreLineageManifestV2([
      syntheticSegment("first", firstInput),
    ]).unwrap();
    const firstRuntime = createCorePrimaryClaudeRuntime({
      store,
      sessionId,
      requestId: "request-1",
      providerId: "claude-code",
      modelSpecifier: "claude-code/sonnet",
      reasoning: "low",
      executionScopeHash: "scope",
      executionCwd: "/workspace",
      getLineage: () => firstManifest,
      materialize: async (start) => {
        starts.push(start);
        return fakeMaterializedRun(start);
      },
      onDiagnostic: (event, detail) => diagnostics.push({ event, detail }),
    }).unwrap();
    expect((await firstRuntime.prepareModelCall(prepareContext(firstInput))).payload).toEqual({
      mode: "full",
    });
    const firstTerminal = [
      ...firstInput,
      { role: "assistant", content: "answer" },
    ] satisfies ModelMessage[];
    await firstRuntime.recordSuccessfulModelCall(firstTerminal);
    store
      .saveRequestTranscript({
        requestId: "request-1",
        sessionId,
        requestClient: "discord",
        messages: projectStoredMessagesV1([firstTerminal[1]!]).unwrap(),
        corePrimaryLineage: firstManifest,
      })
      .unwrap();
    const firstTranscript = store.getRequestTranscript({ requestId: "request-1" }).unwrap();
    if (!firstTranscript) throw new Error("first transcript missing");
    expect(
      await firstRuntime.finalize({
        terminalTranscript: firstTranscript,
        canonicalMessages: firstTerminal,
        providerState: { lastFamily: "claude-code", containsCrossFamilyTurns: true },
        isCancellationRequested: () => false,
      }),
    ).toBe(true);
    expect(store.listSurfaceMessagesForRequest({ requestId: "request-1" })).toEqual([]);
    const clean = store
      .getCorePrimaryClaudeSessionBinding({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
      })
      .unwrap();
    if (!clean) throw new Error("clean binding missing");

    const earlyInput = [{ role: "user", content: "early" }] satisfies ModelMessage[];
    const earlyLineage = buildCoreLineageManifestV2([
      syntheticSegment("early", earlyInput),
    ]).unwrap();
    expect(
      selectCorePrimaryClaudePrefix({
        lineage: earlyLineage,
        canonicalMessages: earlyInput,
        binding: clean,
        executionScopeHash: "scope",
        executionCwd: "/workspace",
      }).mode,
    ).toBe("fresh");
    const cancelledRuntime = createCorePrimaryClaudeRuntime({
      store,
      sessionId,
      requestId: "cancelled-after-clean",
      providerId: "claude-code",
      modelSpecifier: "claude-code/opus",
      reasoning: "high",
      executionScopeHash: "scope",
      executionCwd: "/workspace",
      getLineage: () => earlyLineage,
      materialize: async (start) => fakeMaterializedRun(start, "opus"),
    }).unwrap();
    await cancelledRuntime.prepareModelCall(prepareContext(earlyInput));
    cancelledRuntime.markTerminalFailure(true);
    expect(
      store
        .getCorePrimaryClaudeSessionBinding({
          providerId: "claude-code",
          requestClient: "discord",
          lilacSessionId: sessionId,
        })
        .unwrap(),
    ).toEqual(clean);
    await cancelledRuntime.retireAtRunEnd();

    const outputMessages = [firstTerminal[1]!] satisfies ModelMessage[];
    const outputKey = {
      requestClient: "discord",
      surfaceId: `discord:${sessionId}`,
      sessionId,
      messageId: "output-1",
      projectionFormatVersion: CORE_SURFACE_PROJECTION_FORMAT_VERSION,
    } as const;
    store.admitCoreSurfaceProjection({
      ...outputKey,
      canonicalMessages: [{ role: "assistant", content: "visible answer" }],
      sourceFacts: {},
      ownedBlobs: [],
    });
    store.linkSurfaceMessagesToRequest({
      requestId: "request-1",
      created: [{ platform: "discord", channelId: sessionId, messageId: "output-1" }],
      last: { platform: "discord", channelId: sessionId, messageId: "output-1" },
    });
    const metadata = store.getCoreRequestAtomMetadata({ requestId: "request-1" }).unwrap();
    if (!metadata) throw new Error("request metadata missing");
    const secondCurrent = [{ role: "user", content: "second" }] satisfies ModelMessage[];
    const secondManifest = buildCoreLineageManifestV2([
      syntheticSegment("first", firstInput),
      {
        atoms: [{ kind: "request", ...metadata }],
        requestSource: {
          aliases: [
            {
              requestClient: "discord",
              surfaceId: `discord:${sessionId}`,
              sessionId,
              messageId: "output-1",
            },
          ],
        },
        canonicalMessages: outputMessages,
      },
      syntheticSegment("second", secondCurrent),
    ]).unwrap();
    const returnedFromApi: CorePrimaryLineageV2 = {
      ...secondManifest,
      segments: secondManifest.segments.map((segment) => ({
        ...segment,
        atoms: segment.atoms.map((atom) =>
          atom.kind === "request" ? { ...atom, providerFamily: "ai-sdk" as const } : atom,
        ),
      })),
    };
    expect(
      selectCorePrimaryClaudePrefix({
        lineage: returnedFromApi,
        canonicalMessages: [...firstInput, ...outputMessages, ...secondCurrent],
        binding: clean,
        executionScopeHash: "scope",
        executionCwd: "/workspace",
      }),
    ).toEqual({ mode: "fresh", reason: "fresh-only" });
    const secondInput = [...firstInput, ...outputMessages, ...secondCurrent];
    const secondRuntime = createCorePrimaryClaudeRuntime({
      store,
      sessionId,
      requestId: "request-2",
      providerId: "claude-code",
      modelSpecifier: "claude-code/opus",
      reasoning: "xhigh",
      executionScopeHash: "scope",
      executionCwd: "/workspace",
      getLineage: () => secondManifest,
      materialize: async (start) => {
        starts.push(start);
        return fakeMaterializedRun(start, "opus");
      },
      onDiagnostic: (event, detail) => diagnostics.push({ event, detail }),
    }).unwrap();
    expect((await secondRuntime.prepareModelCall(prepareContext(secondInput))).payload).toEqual({
      mode: "suffix",
      startIndex: 2,
    });
    expect(starts[1]).toMatchObject({
      mode: "fork",
      baseSessionId: clean.claudeSessionId,
    });
    expect(
      diagnostics.find(
        (entry) => entry.event === "selection" && entry.detail["requestId"] === "request-1",
      )?.detail,
    ).toMatchObject({
      requestId: "request-1",
      sessionId,
      requestClient: "discord",
      providerId: "claude-code",
      mode: "fresh",
      reason: "missing-binding",
      model: "claude-code/sonnet",
      reasoning: "low",
      bindingHead: null,
      bindingRevision: null,
    });
    expect(
      diagnostics.find(
        (entry) => entry.event === "promotion" && entry.detail["requestId"] === "request-1",
      )?.detail,
    ).toMatchObject({ mode: "cas", reason: "binding-promoted", promoted: true });
    expect(
      diagnostics.find(
        (entry) => entry.event === "selection" && entry.detail["requestId"] === "request-2",
      )?.detail,
    ).toMatchObject({
      mode: "fork",
      reason: "exact-binding",
      model: "claude-code/opus",
      reasoning: "xhigh",
      bindingRevision: 1,
    });
    expect(
      secondRuntime.inputEstimateFloor({
        canonicalMessages: secondInput,
        estimateMessagesTokens: (messages) => messages.length * 10,
      }),
    ).toBe(130);
    await firstRuntime.retireAtRunEnd();
    await secondRuntime.retireAtRunEnd();
    store.close();
  });

  it("retires a compacted candidate and preserves the clean base on cancellation", async () => {
    const store = await createStore();
    const messages = [{ role: "user", content: "candidate" }] satisfies ModelMessage[];
    let lineage: CorePrimaryLineageV2 = buildCoreLineageManifestV2([
      syntheticSegment("candidate", messages),
    ]).unwrap();
    const runtime = createCorePrimaryClaudeRuntime({
      store,
      sessionId: "channel",
      requestId: "cancelled",
      providerId: "claude-code",
      modelSpecifier: "claude-code/sonnet",
      reasoning: "medium",
      executionScopeHash: "scope",
      executionCwd: "/workspace",
      getLineage: () => lineage,
      materialize: async (start) => fakeMaterializedRun(start),
    }).unwrap();
    await runtime.prepareModelCall(prepareContext(messages));
    lineage = createCorePrimaryLineageFreshOnlyV2("compaction-checkpoint-transform").unwrap();
    await runtime.prepareModelCall(prepareContext(messages));
    expect(
      store.getCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: "channel",
        requestId: "cancelled",
        attemptIndex: 0,
      })?.state,
    ).toBe("failed");
    runtime.markTerminalFailure(true);
    expect(
      store
        .getCorePrimaryClaudeSessionBinding({
          providerId: "claude-code",
          requestClient: "discord",
          lilacSessionId: "channel",
        })
        .unwrap(),
    ).toBeNull();
    expect(
      store.getCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: "channel",
        requestId: "cancelled",
        attemptIndex: 2,
      })?.state,
    ).toBe("cancelled");
    await runtime.retireAtRunEnd();
    store.close();
  });

  it("reports a post-publication promotion exception without relabeling native finalization", async () => {
    const store = await createStore();
    const diagnostics: Array<{ event: string; detail: Readonly<Record<string, unknown>> }> = [];
    const sessionId = "promotion-error-channel";
    const inputMessages = [{ role: "user", content: "publish first" }] satisfies ModelMessage[];
    const manifest = buildCoreLineageManifestV2([
      syntheticSegment("promotion-error", inputMessages),
    ]).unwrap();
    const runtime = createCorePrimaryClaudeRuntime({
      store,
      sessionId,
      requestId: "promotion-error",
      providerId: "claude-code",
      modelSpecifier: "claude-code/sonnet",
      reasoning: "medium",
      executionScopeHash: "scope",
      executionCwd: "/workspace",
      getLineage: () => manifest,
      materialize: async (start) => fakeMaterializedRun(start),
      onDiagnostic: (event, detail) => diagnostics.push({ event, detail }),
    }).unwrap();
    await runtime.prepareModelCall(prepareContext(inputMessages));
    const responseMessages = [{ role: "assistant", content: "published" }] satisfies ModelMessage[];
    const canonicalMessages = [...inputMessages, ...responseMessages];
    await runtime.recordSuccessfulModelCall(canonicalMessages);
    store
      .saveRequestTranscript({
        requestId: "promotion-error",
        sessionId,
        requestClient: "discord",
        messages: projectStoredMessagesV1(responseMessages).unwrap(),
        corePrimaryLineage: manifest,
      })
      .unwrap();
    const terminal = store.getRequestTranscript({ requestId: "promotion-error" }).unwrap();
    if (!terminal) throw new Error("terminal transcript missing");
    store.promoteCorePrimaryClaudeSessionBinding = () =>
      Result.err(
        new TranscriptStoreSqliteDriverFailure({
          operation: "promote primary binding",
          code: "SQLITE_IOERR",
          message: "simulated promotion database failure",
        }),
      );

    expect(
      await runtime.finalize({
        terminalTranscript: terminal,
        canonicalMessages,
        providerState: { lastFamily: "claude-code", containsCrossFamilyTurns: false },
        isCancellationRequested: () => false,
      }),
    ).toBe(false);
    expect(
      store.getCorePrimaryClaudeSessionAttempt({
        providerId: "claude-code",
        requestClient: "discord",
        lilacSessionId: sessionId,
        requestId: "promotion-error",
        attemptIndex: 0,
      })?.state,
    ).toBe("succeeded");
    expect(diagnostics.some((entry) => entry.event === "canonical-published")).toBe(true);
    expect(diagnostics.some((entry) => entry.event === "promotion-failed")).toBe(true);
    expect(diagnostics.some((entry) => entry.event === "candidate-finalization-failed")).toBe(
      false,
    );
    expect(diagnostics.some((entry) => entry.event === "canonical-publication-failed")).toBe(false);
    await runtime.retireAtRunEnd();
    store.close();
  });
});

describe("primary handoffs without Discord lineage", () => {
  it.each(["claude-code", "ai-sdk"] as const)(
    "hands off text-only history from %s",
    (lastFamily) => {
      const messages: ModelMessage[] = [
        { role: "user", content: "Remember the task" },
        { role: "assistant", content: "We are fixing the provider" },
        { role: "user", content: "Continue" },
      ];
      const input = {
        canonicalMessages: messages,
        lineage: undefined,
        replayHistoricalPrefix: false,
        sourceProviderState: { lastFamily, containsCrossFamilyTurns: false },
      };
      const targetFamily = lastFamily === "claude-code" ? "ai-sdk" : "claude-code";
      const projected = prepareCorePrimaryHistoryView({ ...input, targetFamily });
      expect(projected[0]?.content).toContain("[Conversation handoff]");
      expect(projected.slice(1)).toEqual(messages.slice(-1));
      expect(prepareCorePrimaryHistoryView({ ...input, targetFamily: lastFamily })).toEqual(
        messages,
      );
    },
  );

  it.each([false, true])(
    "makes retained Claude tool history portable after compaction=%s",
    async (compacted) => {
      const foreign: ModelMessage[] = [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "computer",
              toolName: "mcp_computer_use_execute",
              input: { code: "inspect screen" },
              providerExecuted: true,
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "computer",
              toolName: "mcp_computer_use_execute",
              output: { type: "text", value: "screen capture ".repeat(1000) },
            },
          ],
        },
        { role: "assistant", content: "Inspected the screen." },
      ];
      const current: ModelMessage[] = [
        { role: "user", content: "What context did you receive?" },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "current", toolName: "read", input: {} }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "current",
              toolName: "read",
              output: { type: "text", value: "current result" },
            },
          ],
        },
      ];
      const messages: ModelMessage[] = [
        {
          role: "user",
          content: compacted ? "Earlier conversation summary" : "Old computer task ".repeat(1000),
        },
        ...foreign,
        ...current,
      ];
      const original = structuredClone(messages);
      expect((await openAIRequestCodec.messages(messages)).status).toBe("error");
      const projected = prepareCorePrimaryHistoryView({
        canonicalMessages: messages,
        lineage: undefined,
        replayHistoricalPrefix: false,
        targetFamily: "ai-sdk",
      });
      expect(projected[0]?.content).toContain("[Conversation handoff]");
      expect(projected.slice(1)).toEqual(current);
      expect((await openAIRequestCodec.messages(projected)).status).toBe("ok");
      expect(messages).toEqual(original);
    },
  );

  it("preserves same-family API tool history without a handoff", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "read", toolName: "read", input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "read",
            toolName: "read",
            output: { type: "text", value: "read result" },
          },
        ],
      },
      { role: "user", content: "Continue" },
    ];
    expect(
      prepareCorePrimaryHistoryView({
        canonicalMessages: messages,
        lineage: undefined,
        replayHistoricalPrefix: false,
        targetFamily: "ai-sdk",
      }),
    ).toEqual(messages);
  });
});

describe("history that Core has built itself", () => {
  const toolTurn = (providerExecuted: boolean): ModelMessage[] => [
    { role: "user", content: "Read the file" },
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "read", toolName: "read", input: {}, providerExecuted },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "read",
          toolName: "read",
          output: { type: "text", value: "result" },
        },
      ],
    },
    { role: "assistant", content: "Done" },
  ];
  const replays = (
    input: Pick<
      Parameters<typeof shouldReplayCorePrimaryHistory>[0],
      "lineage" | "canonicalMessages" | "targetFamily"
    >,
  ) => shouldReplayCorePrimaryHistory({ ...input, historicalEnd: 4, store: {} });

  it.each(["ai-sdk", "claude-code"] as const)(
    "hands an unverified history to %s only when the other family ran its tools",
    (targetFamily) => {
      const lineage = createCorePrimaryLineageFreshOnlyV2(
        "compaction-checkpoint-transform",
        4,
      ).unwrap();
      const isClaude = targetFamily === "claude-code";
      const current: ModelMessage = { role: "user", content: "And now?" };
      const own = [...toolTurn(isClaude), current];
      const foreign = [...toolTurn(!isClaude), current];
      expect(replays({ lineage, canonicalMessages: own, targetFamily })).toBe(false);
      expect(replays({ lineage, canonicalMessages: foreign, targetFamily })).toBe(true);
    },
  );

  it("does not take a stored turn for foreign because an unverified history came before it", () => {
    const canonicalMessages = toolTurn(false);
    const lineage = buildCoreLineageManifestV2([
      {
        atoms: [
          {
            kind: "request",
            requestId: "after-a-compaction",
            transcriptDigest: "11".repeat(32),
            providerFamily: "ai-sdk",
            containsCrossFamilyTurns: true,
          },
        ],
        requestSource: {
          aliases: [
            {
              requestClient: "discord",
              surfaceId: "discord:channel",
              sessionId: "channel",
              messageId: "output",
            },
          ],
        },
        canonicalMessages: projectStoredMessagesV1(canonicalMessages).unwrap(),
      },
    ]).unwrap();
    expect(replays({ lineage, canonicalMessages, targetFamily: "ai-sdk" })).toBe(false);
    expect(replays({ lineage, canonicalMessages, targetFamily: "claude-code" })).toBe(true);
  });

  it("keeps a summary and unanswered input whole in a real change of family", () => {
    const summary: ModelMessage = {
      role: "user",
      content: `<context-compaction>\n${"The user wants this. ".repeat(100)}\n</context-compaction>`,
    };
    const joined: ModelMessage = { role: "user", content: "Also do this. ".repeat(100) };
    const current: ModelMessage = { role: "user", content: "And now?" };
    const canonicalMessages = [summary, ...toolTurn(true), joined, current];
    const expected: ModelMessage[] = [
      summary,
      { role: "user", content: expect.stringContaining("[Conversation handoff]") },
      joined,
      current,
    ];
    expect(
      prepareCorePrimaryHistoryView({
        canonicalMessages,
        lineage: createCorePrimaryLineageFreshOnlyV2("job-wake", 6).unwrap(),
        replayHistoricalPrefix: true,
        targetFamily: "ai-sdk",
      }),
    ).toEqual(expected);
    expect(
      prepareCorePrimaryHistoryView({
        canonicalMessages,
        lineage: undefined,
        replayHistoricalPrefix: false,
        targetFamily: "ai-sdk",
      }),
    ).toEqual(expected);
  });
});
