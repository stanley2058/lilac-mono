import { Result } from "better-result";
import { projectNativeOutput } from "../../../src/surface/native/output-projection";
import { Attachment } from "../../../src/tool-server/tools/attachment";
import { readFile, rm } from "node:fs/promises";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  completed,
  createNativeIntegrationFixture,
  integrationValue,
  nativeFixtureTextResponse,
  nativePrompt,
  turnSettled,
  waitForStore,
} from "./integration-fixture";
import { serializeCitation } from "@stanley2058/lilac-client-protocol";

test("a skipped reply is silent and the next prompt retains its reason", async () => {
  const prompts: string[] = [];
  const reason = "The question was addressed to another participant.";
  const fixture = await createNativeIntegrationFixture({
    realBus: true,
    model: new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        if (prompts.length > 1)
          return nativeFixtureTextResponse("It was addressed to someone else.");
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "reasoning-start" as const, id: "thinking" },
              {
                type: "reasoning-delta" as const,
                id: "thinking",
                delta: "Another participant is answering.",
              },
              { type: "reasoning-end" as const, id: "thinking" },
              { type: "text-start" as const, id: "draft" },
              { type: "text-delta" as const, id: "draft", delta: "Draft reply." },
              { type: "text-end" as const, id: "draft" },
              {
                type: "tool-call" as const,
                toolName: "skip_reply",
                toolCallId: "skip-1",
                input: JSON.stringify({ reason }),
              },
              {
                type: "finish" as const,
                finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
                usage: {
                  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 0, text: 0, reasoning: 0 },
                },
              },
            ],
          }),
        };
      },
    }),
  });
  try {
    const { client } = fixture.connect();
    const thread = await client.threads.create({
      commandId: crypto.randomUUID(),
      title: "Silent turn",
    });
    const first = await client.inputs.submit(nativePrompt(thread.id, "Alex, can you check?"));
    await completed(fixture.store, first.inputId);
    await turnSettled(fixture.store, thread.id, first.turnId);
    expect(prompts).toHaveLength(1);
    const view = await client.threads.sync({ threadId: thread.id });
    expect(view.kind).toBe("window");
    if (view.kind === "window") {
      const parts = view.slots.flatMap((slot) =>
        slot.kind === "ready"
          ? slot.messages.filter((m) => m.role === "assistant").flatMap((m) => m.parts)
          : [],
      );
      expect(parts).toContainEqual(
        expect.objectContaining({
          type: "data-activity",
          data: expect.objectContaining({ kind: "thinking", state: "complete" }),
        }),
      );
      expect(parts.filter((part) => part.type === "text")).toEqual([]);
    }
    const next = await client.inputs.submit(nativePrompt(thread.id, "Why did you skip that?"));
    await completed(fixture.store, next.inputId);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.split(reason)).toHaveLength(2);
  } finally {
    await fixture.close();
  }
});

test.each(["prompt", "followup"] as const)(
  "%s expands saved citations for the model while retaining the original display input",
  async (mode) => {
    const prompts: string[] = [];
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fixture = await createNativeIntegrationFixture({
      realBus: true,
      model: new MockLanguageModelV4({
        modelId: "citation-fixture",
        doStream: async ({ prompt }) => {
          prompts.push(JSON.stringify(prompt));
          if (mode === "followup" && prompts.length === 1) {
            started.resolve();
            await release.promise;
          }
          return nativeFixtureTextResponse("Quoted reply.");
        },
      }),
    });
    try {
      const { client } = fixture.connect();
      const thread = await client.threads.create({
        commandId: crypto.randomUUID(),
        title: "Citations",
      });
      if (mode === "followup") {
        await client.inputs.submit(nativePrompt(thread.id, "Begin"));
        await started.promise;
      }
      const link = serializeCitation({
        version: 1,
        threadId: thread.id,
        messageId: "removed-response",
        text: "The original saved claim.",
        comment: "Explain this claim.",
        start: 0,
        end: 25,
        prefix: "",
        suffix: "",
      });
      const receipt = await client.inputs.submit(nativePrompt(thread.id, link, mode));
      release.resolve();
      await completed(fixture.store, receipt.inputId);
      expect(prompts).toHaveLength(mode === "prompt" ? 1 : 2);
      expect(prompts.at(-1)).toContain("The original saved claim.");
      expect(prompts.at(-1)).toContain("Explain this claim.");
      expect(prompts.at(-1)).toContain("assistant_citations");
      expect(prompts.at(-1)).not.toContain("lilac-citation:");
      expect(fixture.store.getInput(receipt.inputId).unwrap().text).toBe(link);
    } finally {
      release.resolve();
      await fixture.close();
    }
  },
);

describe("native runtime integration", () => {
  test("attachment.add_files stores native resources and links projected replies", async () => {
    let fixture: Awaited<ReturnType<typeof createNativeIntegrationFixture>>;
    let threadId = "";
    const model = new MockLanguageModelV4({
      doStream: async () => {
        const thread = fixture.store.getThreadRecord(threadId).unwrap();
        const tool = new Attachment({
          bus: fixture.bus,
          blobStore: fixture.blobs,
          outputLifecycle: {
            registerOutputHandle: () => {
              throw new Error("Native attachments must use native resources");
            },
          },
          nativeOutput: fixture.runtime.attachmentOutput,
        });
        const filename = path.join(fixture.workspaceRoot, "report.txt");
        await writeFile(filename, "native attachment bytes");
        const context = {
          requestId: thread.activeRunId!,
          requestClient: "native",
          sessionId: `native:${threadId}`,
          serverOwnedRequest: true,
          requestInitiator: { platform: "native" as const, userId: thread.starterId },
          requestInitiatorSessionId: threadId,
          cwd: fixture.workspaceRoot,
        };
        const denied = await tool.call(
          "attachment.add_files",
          { paths: [filename] },
          { context: { ...context, serverOwnedRequest: false } },
        );
        expect(denied.isErr()).toBe(true);
        const sent = await tool.call("attachment.add_files", { paths: [filename] }, { context });
        expect(sent.match({ ok: () => null, err: (error) => error })).toBeNull();
        await rm(filename);
        return nativeFixtureTextResponse("Attached report.");
      },
    });
    fixture = await createNativeIntegrationFixture({ realBus: true, model });
    try {
      const { client } = fixture.connect();
      const viewer = (await client.bootstrap.get({})).viewer;
      const thread = await client.threads.create({
        commandId: crypto.randomUUID(),
        title: "Attachments",
      });
      threadId = thread.id;
      const receipt = await client.inputs.submit(nativePrompt(threadId, "Create a report"));
      await completed(fixture.store, receipt.inputId);
      await waitForStore(fixture.store, () => {
        const snapshot = fixture.store.sync(viewer.id, threadId).unwrap();
        return (
          snapshot.kind === "window" &&
          snapshot.slots.some((slot) => slot.kind === "ready" && slot.state === "complete")
        );
      });
      const snapshot = await client.threads.sync({ threadId });
      if (snapshot.kind !== "window") throw new Error("Expected native window");
      const parts = snapshot.slots.flatMap((slot) =>
        slot.kind === "ready" ? slot.messages.flatMap((message) => message.parts) : [],
      );
      const resource = parts.find((part) => part.type === "data-resource");
      expect(resource?.data).toMatchObject({ name: "report.txt", state: "ready" });
      if (!resource) throw new Error("Missing native resource");
      const upload = fixture.store.readUpload(viewer.id, resource.data.resourceId).unwrap();
      expect(upload.published).toBe(true);
      const access = fixture.runtime.resources.scopedAccess(viewer.id);
      await mkdir(path.join(fixture.workspaceRoot, "downloads"));
      const materialized = (
        await access.materialize(upload.resourceUri!, {
          targetDirectory: path.join(fixture.workspaceRoot, "downloads"),
          maxBytes: 1024,
        })
      ).unwrap();
      expect(await readFile(materialized.path, "utf8")).toBe("native attachment bytes");
      const links = fixture.store.listProjectedMessageLinks().unwrap();
      expect(links).toHaveLength(1);
      expect(links[0]!.messageIds).toHaveLength(2);
      expect(fixture.transcript.listRecentAgentWrites({ client: "native" })).toHaveLength(1);
      expect(fixture.fatalErrors).toEqual([]);
    } finally {
      await fixture.close();
    }
  });

  test("a subagent reads resources from its user's thread without verified ingress", async () => {
    const fixture = await createNativeIntegrationFixture();
    try {
      const { client } = fixture.connect();
      const viewer = (await client.bootstrap.get({})).viewer;
      const thread = await client.threads.create({
        commandId: crypto.randomUUID(),
        title: "Parent files",
      });
      const bytes = new TextEncoder().encode("parent file");
      const reserved = integrationValue(
        fixture.runtime.resources.reserve(viewer.id, {
          threadId: thread.id,
          filename: "notes.txt",
          mediaType: "text/plain",
          size: bytes.byteLength,
        }),
      );
      const ready = integrationValue(
        await fixture.runtime.resources.upload(viewer.id, reserved.id, new Response(bytes).body!),
      );
      integrationValue(
        fixture.store.upsertUser({
          id: "bob",
          role: "participant",
          providerId: "bob",
          displayName: "bob",
          toolMode: "full",
        }),
      );
      const child = {
        requestId: `sub:native:${thread.id}:parent:child`,
        sessionId: `sub:native:${thread.id}:named:reader`,
        requestClient: "unknown",
        subagentProfile: "full",
        requestInitiator: { platform: "native" as const, userId: viewer.id },
        requestInitiatorSessionId: thread.id,
      };

      const access = fixture.runtime.resourceAccessForContext(child);
      if (!access) throw new Error("Expected subagent resource access");
      expect(access.describe(ready.resourceUri!).isOk()).toBe(true);
      expect(
        fixture.runtime.resourceAccessForContext({
          ...child,
          requestInitiator: { platform: "native", userId: "bob" },
        }),
      ).toBeUndefined();
      expect(
        fixture.runtime.resourceAccessForContext({
          ...child,
          requestClient: "native",
          sessionId: `native:${thread.id}`,
          subagentProfile: undefined,
          serverOwnedRequest: false,
        }),
      ).toBeUndefined();
    } finally {
      await fixture.close();
    }
  });

  test("startup restores only historical replies with known request ownership", async () => {
    let requestId = "";
    let projectedId = "";
    const fixture = await createNativeIntegrationFixture({
      realBus: true,
      seed: (store, transcript) => {
        const thread = store.createThread("owner", { commandId: "legacy-thread" }).unwrap();
        const receipt = store
          .acceptInput("owner", nativePrompt(thread.id, "Old question"))
          .unwrap();
        const input = store.getInput(receipt.inputId).unwrap();
        requestId = input.requestId;
        store.settleInput(input.id, "admitted").unwrap();
        store.markInputCompleted(input.id).unwrap();
        store
          .projectTurn(thread.id, 0, "old-event", input.turnId!, (slot, projection) => {
            const next = projectNativeOutput(
              slot,
              {
                threadId: thread.id,
                turnId: input.turnId!,
                generation: 0,
                requestId,
                attemptId: "old-attempt",
                sequence: 1,
                ordinal: 1,
                eventId: "old-event",
                occurredAt: 100,
                payload: {
                  type: "text",
                  stepId: "old-step",
                  position: 1,
                  partId: "text",
                  phase: "final_answer",
                  text: "Legacy answer",
                  incomplete: false,
                },
              },
              projection,
            );
            const answer = next.slot.messages.at(-1)!;
            projectedId = answer.id;
            delete answer.metadata!.authorId;
            return Result.ok(next);
          })
          .unwrap();
        store
          .postMessage("owner", thread.id, {
            id: "unknown-standalone",
            role: "assistant",
            metadata: { authorId: "lilac" },
            parts: [{ type: "text", text: "No known request" }],
          })
          .unwrap();
        transcript
          .saveRequestTranscript({
            requestId,
            sessionId: `native:${thread.id}`,
            requestClient: "native",
            messages: [],
            finalText: "Legacy answer",
          })
          .unwrap();
        expect(transcript.listSurfaceMessagesForRequest({ requestId })).toEqual([]);
      },
    });
    try {
      await fixture.runtime.stopOutput();
      (await fixture.runtime.startOutput()).unwrap();
      expect(
        fixture.transcript.listSurfaceMessagesForRequest({ requestId }).map((ref) => ref.messageId),
      ).toEqual([projectedId]);
      await fixture.runtime.stopOutput();
      (await fixture.runtime.startOutput()).unwrap();
      expect(
        fixture.transcript.listSurfaceMessagesForRequest({ requestId }).map((ref) => ref.messageId),
      ).toEqual([projectedId]);
    } finally {
      await fixture.close();
    }
  });

  test("sidebar pagination crosses the RPC boundary with more than 100 conversations", async () => {
    const fixture = await createNativeIntegrationFixture({ realBus: true });
    try {
      const { client } = fixture.connect();
      const bootstrap = await client.bootstrap.get({});
      const ids = Array.from(
        { length: 101 },
        (_, index) =>
          fixture.store
            .createThread(bootstrap.viewer.id, {
              commandId: `page-${index}`,
              title: `Thread ${index}`,
            })
            .unwrap().id,
      );
      const first = await client.sidebar.list({ section: "active", limit: 100 });
      expect(first.items).toHaveLength(100);
      expect(first.total).toBe(101);
      expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
      const second = await client.sidebar.list({
        section: "active",
        limit: 100,
        cursor: first.nextCursor,
      });
      expect(second.items).toHaveLength(1);
      expect(second.nextCursor).toBeUndefined();
      expect([...first.items, ...second.items].map((thread) => thread.id).sort()).toEqual(
        ids.sort(),
      );
    } finally {
      await fixture.close();
    }
  });

  test("local login, socket prompt, durable output and unchanged two-device replay", async () => {
    const fixture = await createNativeIntegrationFixture({ realBus: true });
    try {
      const first = fixture.connect();
      const bootstrap = await first.client.bootstrap.get({});
      expect(bootstrap.viewer.role).toBe("owner");
      const thread = await first.client.threads.create({
        commandId: crypto.randomUUID(),
        title: "Integration",
      });
      const events = await first.client.threads.watch({ threadId: thread.id });
      await events.next();
      const committedText: string[] = [];
      const observe = (async () => {
        for await (const event of events) {
          const changes =
            event.kind === "update"
              ? event.update.changes
              : event.kind === "replay" && event.reply.kind === "delta"
                ? event.reply.changes
                : [];
          for (const change of changes) {
            if (change.kind === "set-part" && change.part.type === "text")
              committedText.push(change.part.text);
            if (change.kind === "append-text") committedText.push(change.text);
          }
          if (changes.some((change) => change.kind === "turn-state" && change.state === "complete"))
            return;
        }
      })();
      const receipt = await first.client.inputs.submit({
        threadId: thread.id,
        commandId: crypto.randomUUID(),
        historyGeneration: 0,
        text: "Hello native",
        mode: "prompt",
        attachmentIds: [],
        skillIds: [],
      });
      await completed(fixture.store, receipt.inputId);
      await observe;
      expect(committedText).toEqual(["Fixture response.\n\n", "Ready for the next message."]);
      const snapshot = await first.client.threads.sync({ threadId: thread.id });
      expect(snapshot.kind).toBe("window");
      if (snapshot.kind !== "window") throw new Error("Expected initial native window");
      expect(JSON.stringify(snapshot)).toContain("Fixture response.");
      expect(
        snapshot.slots.some((slot) => slot.kind === "ready" && slot.state === "complete"),
      ).toBe(true);
      first.socket.close();
      const second = fixture.connect();
      await second.client.bootstrap.get({});
      second.resetTraffic();
      const replay = await second.client.threads.sync({
        threadId: thread.id,
        checkpoint: snapshot.checkpoint,
      });
      expect(replay.kind).toBe("unchanged");
      expect(second.traffic.sent + second.traffic.received).toBeLessThan(1024);
      expect(fixture.fatalErrors).toEqual([]);
      expect(fixture.warnings).toEqual([]);
    } finally {
      await fixture.close();
    }
  });
});
