import { describe, expect, spyOn, test } from "bun:test";
import { Result } from "better-result";
import { storedMessagesV1Schema, type StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { NATIVE_JOB_WAKE_COMMAND_PREFIX } from "@stanley2058/lilac-native-store/store";
import { selectNativeRunMessages } from "../src/turn-transcript";
import { stripLeadingSurfaceMetadataLine } from "@stanley2058/lilac-surface-contracts/surface-metadata";
import { fixture } from "./execution-fixture";
import { projectAssistantTextHistory } from "@stanley2058/lilac-transcript/assistant-text-history";

describe("native turn transcripts", () => {
  type Mode = "full" | "turn" | "mixed";
  const labels = (messages: readonly StoredMessageV1[]) =>
    messages.map((message) => {
      if (typeof message.content === "string") return message.content;
      const text = message.content.find((part) => part.type === "text");
      // DM inputs carry a fixed instruction paragraph before the typed text.
      return text?.type === "text"
        ? (stripLeadingSurfaceMetadataLine(text.text).split("\n\n").at(-1) ?? "")
        : "";
    });
  const harness = (mode: Mode, direct = false, identical = false) => {
    const f = fixture(undefined, direct);
    let finished = 0;
    const text = (kind: "m" | "a", turn: number) => (identical ? kind : `${kind}${turn}`);
    /**
     * A checkpoint is a run that compacted. A recovered run inherited that compaction from its
     * checkpoint, so it has no compaction metadata.
     */
    const finish = async (
      compaction?: "checkpoint" | "recovered",
      thinking?: "signed" | "separate" | "repaired" | "replaced",
    ) => {
      finished += 1;
      const request = f.request();
      const published = storedMessagesV1Schema.parse(f.published.at(-1)!.data.messages);
      const answer: StoredMessageV1 = { role: "assistant", content: text("a", finished) };
      if (thinking === "signed")
        answer.content = [
          { type: "reasoning", text: "", providerOptions: { anthropic: { signature: "old" } } },
          { type: "text", text: text("a", finished) },
        ];
      if (thinking === "separate")
        published.push({
          role: "assistant",
          content: [
            { type: "reasoning", text: "", providerOptions: { anthropic: { signature: "old" } } },
          ],
        });
      const all: StoredMessageV1[] = compaction
        ? [
            { role: "user", content: "<context-compaction>summary</context-compaction>" },
            published.at(-1)!,
            answer,
          ]
        : [...published, answer];
      const turnRows = mode === "turn" || (mode === "mixed" && finished > 2);
      f.transcripts
        .saveRequestTranscript({
          ...request,
          requestClient: "native",
          ...(compaction === "checkpoint"
            ? { contextMeta: { type: "compaction", formatVersion: 1 } as const, messages: all }
            : {
                messages:
                  thinking === "replaced"
                    ? all.map((message): StoredMessageV1 => {
                        if (message.role !== "assistant" || typeof message.content === "string")
                          return message;
                        return {
                          ...message,
                          content: message.content.map((part) =>
                            part.type === "reasoning"
                              ? {
                                  ...part,
                                  providerOptions: { anthropic: { signature: "replacement" } },
                                }
                              : part,
                          ),
                        };
                      })
                    : thinking === "repaired"
                      ? projectAssistantTextHistory(all)
                      : turnRows
                        ? selectNativeRunMessages(all, request.requestId, published)
                        : all,
              }),
        })
        .unwrap();
      if (turnRows && !compaction && !thinking) {
        const saved = f.transcripts.getRequestTranscript({ requestId: request.requestId }).unwrap();
        expect(labels(saved!.messages)).toEqual([text("m", finished), text("a", finished)]);
      }
      (await f.execution.runnerLifecycle.settled(request, "completed")).unwrap();
    };
    const send = async (at: number) => {
      f.setNow(at);
      const receipt = f.submit(text("m", finished + 1));
      (await f.execution.kick(f.thread.id)).unwrap();
      return {
        input: f.store.getInput(receipt.inputId).unwrap(),
        history: labels(storedMessagesV1Schema.parse(f.published.at(-1)!.data.messages)),
      };
    };
    return { f, finish, send };
  };

  test("does not treat replacement thinking as a repaired cutoff", async () => {
    const { f, finish, send } = harness("turn");
    try {
      await send(1_000);
      await finish(undefined, "signed");
      await send(2_000);
      await finish(undefined, "replaced");
      f.setMaxAge(1_500);
      expect((await send(3_000)).history).toEqual(["m3"]);
    } finally {
      f.close();
    }
  });

  test.each(["signed", "separate"] as const)(
    "retains later turns across a repaired thinking cutoff (%s)",
    async (thinking) => {
      const { f, finish, send } = harness("turn");
      try {
        await send(1_000);
        await finish(undefined, thinking);
        await send(2_000);
        await finish();
        await send(3_000);
        await finish(undefined, "repaired");
        f.setMaxAge(1_500);
        expect((await send(3_100)).history).toEqual(["m2", "a2", "m3", "a3", "m4"]);
        await finish();
        expect((await send(3_600)).history).toEqual(["m3", "a3", "m4", "a4", "m5"]);
      } finally {
        f.close();
      }
    },
  );

  test.each(["signed", "separate"] as const)(
    "trims two old turn rows from a repaired full snapshot (%s)",
    async (thinking) => {
      const { f, finish, send } = harness("turn");
      try {
        await send(1_000);
        await finish(undefined, thinking);
        await send(2_000);
        await finish();
        await send(3_000);
        await finish();
        await send(4_000);
        await finish(undefined, "repaired");
        f.setMaxAge(2_000);
        expect((await send(4_100)).history).toEqual(["m3", "a3", "m4", "a4", "m5"]);
      } finally {
        f.close();
      }
    },
  );

  test("retains repaired history across successive canonical starts", async () => {
    const { f, finish, send } = harness("turn");
    try {
      await send(1_000);
      await finish();
      await send(2_000);
      await finish(undefined, "signed");
      f.setMaxAge(1_500);
      expect((await send(3_000)).history).toEqual(["m2", "a2", "m3"]);
      await finish(undefined, "repaired");
      expect((await send(3_600)).history).toEqual(["m3", "a3", "m4"]);
    } finally {
      f.close();
    }
  });

  test.each<[Mode, "distinct" | "identical"]>([
    ["full", "distinct"],
    ["turn", "distinct"],
    ["mixed", "distinct"],
    ["full", "identical"],
  ])(
    "rebuilds the same history across an advancing cutoff from %s rows of %s turns",
    async (mode, turns) => {
      const { f, finish, send } = harness(mode, false, turns === "identical");
      const shown = (...texts: string[]) =>
        turns === "identical" ? texts.map((text) => text[0]!) : texts;
      try {
        expect((await send(1_000)).history).toEqual(shown("m1"));
        await finish();
        const second = await send(2_000);
        expect(second.history).toEqual(shown("m1", "a1", "m2"));
        await finish();
        f.setMaxAge(1_500);
        const third = await send(3_000);
        expect(third.history).toEqual(shown("m2", "a2", "m3"));
        expect(third.input.canonicalHistoryStartRequestId).toBe(second.input.requestId);
        await finish();
        expect((await send(3_100)).history).toEqual(shown("m2", "a2", "m3", "a3", "m4"));
        await finish();
        const fifth = await send(3_600);
        expect(fifth.history).toEqual(shown("m3", "a3", "m4", "a4", "m5"));
        expect(fifth.input.canonicalHistoryStartRequestId).toBe(third.input.requestId);
        await finish();
        f.setMaxAge(undefined);
        const sixth = await send(3_700);
        expect(sixth.history).toEqual(shown("m3", "a3", "m4", "a4", "m5", "a5", "m6"));
        expect(sixth.input.canonicalHistoryStartRequestId).toBe(third.input.requestId);
      } finally {
        f.close();
      }
    },
  );

  test.each<Mode>(["full", "turn", "mixed"])(
    "keeps DM session windows from %s rows",
    async (mode) => {
      const { f, finish, send } = harness(mode, true);
      try {
        f.setDmGap(1_000);
        const first = await send(1_000);
        await finish();
        await send(1_900);
        await finish();
        const third = await send(2_800);
        expect(third.history).toEqual(["m1", "a1", "m2", "a2", "m3"]);
        expect(third.input.canonicalHistoryStartRequestId).toBe(first.input.requestId);
        await finish();
        const context = () => f.execution.context("owner", f.thread.id).unwrap();
        f.setNow(3_700);
        expect(context()).toMatchObject({ firstTurnPosition: 0, expiresAt: 2_800 + 1_000 + 1 });
        f.setNow(3_801);
        expect(context().firstTurnPosition).toBeNull();
        const fresh = await send(5_601);
        expect(fresh.history).toEqual(["m4"]);
        expect(context()).toMatchObject({ active: true, firstTurnPosition: 3 });
        expect(fresh.input.canonicalHistoryStartRequestId).toBe(fresh.input.requestId);
        await finish();
        const next = await send(5_700);
        expect(next.history).toEqual(["m4", "a4", "m5"]);
        expect(next.input.canonicalHistoryStartRequestId).toBe(fresh.input.requestId);
      } finally {
        f.close();
      }
    },
  );

  test("continues from a compaction checkpoint followed by turn rows", async () => {
    const { f, finish, send } = harness("turn");
    try {
      await send(1_000);
      await finish();
      await send(2_000);
      await finish("checkpoint");
      await send(3_000);
      await finish();
      expect(f.execution.context("owner", f.thread.id).unwrap().hasSummary).toBe(true);
      expect((await send(4_000)).history).toEqual([
        "<context-compaction>summary</context-compaction>",
        "m2",
        "a2",
        "m3",
        "a3",
        "m4",
      ]);
    } finally {
      f.close();
    }
  });

  const mockMissingTranscripts = (f: ReturnType<typeof fixture>, requestIds: readonly string[]) => {
    const read = f.transcripts.getRequestTranscript.bind(f.transcripts);
    spyOn(f.transcripts, "getRequestTranscript").mockImplementation((input) =>
      requestIds.includes(input.requestId) ? Result.ok(null) : read(input),
    );
  };
  const show = (
    f: ReturnType<typeof fixture>,
    turnId: string | undefined,
    text: string,
    phase: "commentary" | "final" = "final",
  ) =>
    f.store
      .appendMessage(f.thread.id, 0, turnId!, {
        id: crypto.randomUUID(),
        role: "assistant",
        metadata: { phase },
        parts: [
          { type: "text", text: text.slice(0, 1) },
          { type: "text", text: text.slice(1) },
        ],
      })
      .unwrap();

  test("keeps the turns inside the cutoff when the row before them is missing", async () => {
    const { f, finish, send } = harness("turn");
    try {
      const { input } = await send(1_000);
      await finish();
      await send(2_000);
      await finish("checkpoint");
      await send(3_000);
      await finish();
      mockMissingTranscripts(f, [input.requestId]);
      f.setMaxAge(2_500);
      expect((await send(4_000)).history).toEqual(["m2", "a2", "m3", "a3", "m4"]);
    } finally {
      f.close();
    }
  });

  test("a DM run keeps the shown text of an expired turn in its context window", async () => {
    const { f, finish, send } = harness("turn", true);
    try {
      const { input } = await send(1_000);
      await finish();
      await send(2_000);
      await finish();
      show(f, input.turnId, "shown reply");
      mockMissingTranscripts(f, [input.requestId]);
      expect((await send(3_000)).history).toEqual(["m1", "shown reply", "m2", "a2", "m3"]);
    } finally {
      f.close();
    }
  });

  test("an expired compact command keeps its shown text without the run instruction", async () => {
    const { f, send } = harness("turn");
    try {
      const receipt = f.store
        .acceptInput("owner", {
          threadId: f.thread.id,
          commandId: "compact",
          historyGeneration: 0,
          text: "/compact",
          mode: "prompt",
          attachmentIds: [],
          skillIds: [],
          command: { id: "compact", arguments: "" },
        })
        .unwrap();
      (await f.execution.kick(f.thread.id)).unwrap();
      expect(JSON.stringify(f.published.at(-1)!.data.messages)).toContain("Briefly acknowledge");
      (await f.execution.runnerLifecycle.settled(f.request(), "completed")).unwrap();

      expect(f.store.getInput(receipt.inputId).unwrap().completedAt).toBeDefined();
      expect((await send(2_000)).history).toEqual(["/compact", "m1"]);
    } finally {
      f.close();
    }
  });

  test("an expired turn omits text that the thread does not show", async () => {
    const { f, send } = harness("turn");
    try {
      const deliver = async (commandId: string, text: string) => {
        const receipt = f.store
          .acceptSurfaceInput(
            "owner",
            {
              threadId: f.thread.id,
              commandId,
              historyGeneration: 0,
              text,
              mode: "prompt",
              attachmentIds: [],
              skillIds: [],
            },
            "lilac",
          )
          .unwrap();
        (await f.execution.kick(f.thread.id)).unwrap();
        const request = f.request();
        const input = f.store.getInput(receipt.inputId).unwrap();
        show(f, input.turnId, `reply to ${commandId}`);
        f.transcripts
          .saveRequestTranscript({
            ...request,
            requestClient: "native",
            messages: [{ role: "user", content: "expired" }],
          })
          .unwrap();
        (await f.execution.runnerLifecycle.settled(request, "completed")).unwrap();
        return input;
      };
      const wake = await deliver(`${NATIVE_JOB_WAKE_COMMAND_PREFIX}1`, "internal wake text");
      const deleted = await deliver("deleted", "deleted text");
      const edited = await deliver("edited", "original text");
      f.store.updateSurfaceMessage("owner", f.thread.id, deleted.messageId, null).unwrap();
      f.store
        .updateSurfaceMessage("owner", f.thread.id, edited.messageId, {
          id: edited.messageId,
          role: "assistant",
          metadata: { inputId: edited.id },
          parts: [{ type: "text", text: "edited text" }],
        })
        .unwrap();
      mockMissingTranscripts(f, [wake.requestId, deleted.requestId, edited.requestId]);

      const hidden = "(This message is not shown in the conversation.)";
      expect((await send(2_000)).history).toEqual([
        hidden,
        "reply to job-wake:1",
        hidden,
        "reply to deleted",
        "edited text",
        "reply to edited",
        "m1",
      ]);
    } finally {
      f.close();
    }
  });

  test.each<Mode>(["full", "turn", "mixed"])(
    "continues an idle thread from its visible messages once %s rows expired",
    async (mode) => {
      const { f, finish, send } = harness(mode);
      try {
        const expired: string[] = [];
        for (const [at, compaction] of [
          [1_000, undefined],
          [2_000, "checkpoint"],
          [3_000, undefined],
        ] as const) {
          const { input } = await send(at);
          show(f, input.turnId, `visible ${at}`);
          await finish(compaction);
          expired.push(input.requestId);
        }
        mockMissingTranscripts(f, expired);
        const visible = ["m1", "visible 1000", "m2", "visible 2000", "m3", "visible 3000"];

        expect(f.execution.context("owner", f.thread.id).unwrap()).toMatchObject({
          firstTurnPosition: 0,
          hasSummary: false,
        });
        expect((await send(4_000)).history).toEqual([...visible, "m4"]);
        await finish();
        expect((await send(5_000)).history).toEqual([...visible, "m4", "a4", "m5"]);
        await finish("checkpoint");
        expect((await send(6_000)).history).toEqual([
          "<context-compaction>summary</context-compaction>",
          "m5",
          "a5",
          "m6",
        ]);
        expect(f.warnings).toEqual([]);
      } finally {
        f.close();
      }
    },
  );

  test("an expired turn keeps its attachments, steering, and shown text in order", async () => {
    const { f, send } = harness("turn");
    try {
      const upload = f.store
        .reserveUpload("owner", {
          threadId: f.thread.id,
          filename: "reference.png",
          mediaType: "image/png",
          size: 10,
        })
        .unwrap();
      const claimed = f.store.claimUpload("owner", upload.id).unwrap();
      f.store
        .settleUpload(upload.id, {
          attempt: claimed.attempt,
          historyGeneration: 0,
          state: "ready",
          resourceUri: "resource://r1_00000000000000000000000000000001",
        })
        .unwrap();
      const receipt = f.submit("look", "prompt", [upload.id]);
      (await f.execution.kick(f.thread.id)).unwrap();
      const request = f.request();
      const original = f.published.at(-1)!.data.messages;
      const input = f.store.getInput(receipt.inputId).unwrap();
      show(f, input.turnId, "Checking.", "commentary");
      f.submit("steered", "steer");
      (await f.execution.kick(f.thread.id)).unwrap();
      show(f, input.turnId, "Done.");
      f.transcripts
        .saveRequestTranscript({
          ...request,
          requestClient: "native",
          messages: [{ role: "user", content: "expired" }],
        })
        .unwrap();
      (await f.execution.runnerLifecycle.settled(request, "completed")).unwrap();
      mockMissingTranscripts(f, [request.requestId]);

      expect((await send(2_000)).history).toEqual(["look", "Checking.", "steered", "Done.", "m1"]);
      expect(f.published.at(-1)!.data.messages[0]).toEqual(original[0]!);
      expect(JSON.stringify(original[0])).toContain(
        "resource://r1_00000000000000000000000000000001",
      );
    } finally {
      f.close();
    }
  });

  test("a turn row cannot extend history when the selected start falls inside a checkpoint", async () => {
    const { f, finish, send } = harness("turn");
    try {
      await send(1_000);
      await finish();
      await send(2_000);
      await finish("checkpoint");
      await send(3_000);
      await finish();
      f.setMaxAge(2_500);
      expect((await send(4_000)).history).toEqual(["m4"]);
    } finally {
      f.close();
    }
  });

  test.each<Mode>(["turn", "full"])(
    "keeps a compaction a recovered run inherited for the next turn from %s rows",
    async (mode) => {
      const { f, finish, send } = harness(mode);
      try {
        await send(1_000);
        await finish();
        await send(2_000);
        await finish();
        await send(3_000);
        await finish("recovered");
        expect((await send(4_000)).history).toEqual([
          "<context-compaction>summary</context-compaction>",
          "m3",
          "a3",
          "m4",
        ]);
      } finally {
        f.close();
      }
    },
  );
});

describe("native turn row differential", () => {
  type Scenario = {
    direct?: boolean;
    cut?: number;
    compact?: number;
    mixed?: boolean;
    steer?: boolean;
    failed?: boolean;
    rewind?: boolean;
    gap?: boolean;
    resume?: boolean;
    recoveredCompact?: boolean;
  };
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
  const normalized = (messages: readonly StoredMessageV1[]): unknown => {
    const ids = new Map<string, string>();
    return JSON.parse(
      JSON.stringify(messages).replace(uuid, (id) => {
        if (!ids.has(id)) ids.set(id, `id${ids.size}`);
        return ids.get(id)!;
      }),
    );
  };

  /**
   * Full rows are what native runs persisted before per-turn rows, so both row shapes must rebuild
   * the same context.
   */
  async function publishedHistories(fullRows: boolean, scenario: Scenario) {
    const f = fixture(undefined, scenario.direct);
    const histories: unknown[] = [];
    const turnIds: (string | undefined)[] = [];
    try {
      if (scenario.direct) f.setDmGap(1_500);
      for (let turn = 1; turn <= 6; turn += 1) {
        f.setNow(scenario.gap && turn >= 4 ? turn * 1_000 + 5_000 : turn * 1_000);
        if (turn === 4 && scenario.cut) f.setMaxAge(scenario.cut);
        const receipt = f.submit(`m${turn}`, turn === 3 ? "followup" : "prompt");
        turnIds.push(f.store.getInput(receipt.inputId).unwrap()?.turnId);
        (await f.execution.kick(f.thread.id)).unwrap();
        const request = f.request();
        const published = storedMessagesV1Schema.parse(f.published.at(-1)!.data.messages);
        histories.push(normalized(published));
        let all: StoredMessageV1[] = [...published];
        if (scenario.steer && turn === 2) {
          f.submit("steering", "steer");
          (await f.execution.kick(f.thread.id)).unwrap();
          all.push(...storedMessagesV1Schema.parse(f.published.at(-1)!.data.messages));
        }
        all.push({ role: "user", content: `generated context ${turn}` });
        const compacts = scenario.compact === turn || (scenario.recoveredCompact && turn === 3);
        const withTools = !scenario.compact && !scenario.recoveredCompact;
        if (withTools && turn === 2)
          all.push({
            role: "assistant",
            content: [{ type: "tool-call", toolCallId: "call", toolName: "inspect", input: {} }],
          });
        if (withTools && turn === 3)
          all.push({
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "call",
                toolName: "inspect",
                output: { type: "text", value: "result" },
              },
            ],
          });
        all.push({ role: "assistant", content: `a${turn}` });
        if (compacts)
          all = [
            { role: "user", content: "<context-compaction>summary</context-compaction>" },
            published.at(-1)!,
            { role: "assistant", content: `a${turn}` },
          ];
        if (scenario.resume && turn === 3)
          all.push({ role: "user", content: "resume after crash" });
        const checkpoint = scenario.compact === turn;
        const messages =
          fullRows || checkpoint || (scenario.mixed && turn < 3)
            ? all
            : selectNativeRunMessages(all, request.requestId, published);
        f.transcripts
          .saveRequestTranscript({
            ...request,
            requestClient: "native",
            messages,
            ...(checkpoint && !scenario.failed
              ? { contextMeta: { type: "compaction", formatVersion: 1 } as const }
              : {}),
          })
          .unwrap();
        const outcome =
          scenario.failed && turn === 3 ? "failed" : turn === 5 ? "cancelled" : "completed";
        (await f.execution.runnerLifecycle.settled(request, outcome)).unwrap();
        if (scenario.rewind && turn === 4) {
          const thread = f.store.getThreadRecord(f.thread.id).unwrap();
          (
            await f.execution.rewind("owner", {
              threadId: f.thread.id,
              commandId: crypto.randomUUID(),
              turnId: turnIds[2]!,
              historyGeneration: thread.historyGeneration,
              revision: thread.revision,
            })
          ).unwrap();
        }
      }
      return histories;
    } finally {
      f.close();
    }
  }

  test.each<Scenario>([
    {},
    { steer: true },
    { mixed: true },
    { direct: true },
    { direct: true, gap: true },
    { cut: 2_500 },
    { cut: 1_500 },
    { compact: 2 },
    { compact: 2, cut: 2_500 },
    { compact: 2, cut: 1_500 },
    { compact: 3, failed: true },
    { rewind: true },
    { resume: true },
    { recoveredCompact: true },
  ])("per-turn rows rebuild the history full rows rebuild for %j", async (scenario) => {
    expect(await publishedHistories(false, scenario)).toEqual(
      await publishedHistories(true, scenario),
    );
  });
});
