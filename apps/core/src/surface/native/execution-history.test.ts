import { projectAssistantTextHistory } from "../bridge/request-composition/normalization";
import { describe, expect, spyOn, test } from "bun:test";
import { Result } from "better-result";
import { storedMessagesV1Schema, type StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { selectNativeRunMessages } from "./turn-transcript";
import { stripLeadingSurfaceMetadataLine } from "../bridge/surface-metadata";
import { fixture, value } from "../../../tests/surface/native/execution-fixture";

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
  const harness = (mode: Mode, direct = false) => {
    const f = fixture(undefined, direct);
    let finished = 0;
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
      const answer: StoredMessageV1 = { role: "assistant", content: `a${finished}` };
      if (thinking === "signed")
        answer.content = [
          { type: "reasoning", text: "", providerOptions: { anthropic: { signature: "old" } } },
          { type: "text", text: `a${finished}` },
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
      value(
        f.transcripts.saveRequestTranscript({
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
        }),
      );
      if (turnRows && !compaction && !thinking) {
        const saved = value(f.transcripts.getRequestTranscript({ requestId: request.requestId }));
        expect(labels(saved!.messages)).toEqual([`m${finished}`, `a${finished}`]);
      }
      value(await f.execution.runnerLifecycle.settled(request, "completed"));
    };
    const send = async (at: number) => {
      f.setNow(at);
      const receipt = f.submit(`m${finished + 1}`);
      value(await f.execution.kick(f.thread.id));
      return {
        input: value(f.store.getInput(receipt.inputId)),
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

  test.each<Mode>(["full", "turn", "mixed"])(
    "rebuilds the same history across an advancing cutoff from %s rows",
    async (mode) => {
      const { f, finish, send } = harness(mode);
      try {
        expect((await send(1_000)).history).toEqual(["m1"]);
        await finish();
        const second = await send(2_000);
        expect(second.history).toEqual(["m1", "a1", "m2"]);
        await finish();
        f.setMaxAge(1_500);
        const third = await send(3_000);
        expect(third.history).toEqual(["m2", "a2", "m3"]);
        expect(third.input.canonicalHistoryStartRequestId).toBe(second.input.requestId);
        await finish();
        expect((await send(3_100)).history).toEqual(["m2", "a2", "m3", "a3", "m4"]);
        await finish();
        const fifth = await send(3_600);
        expect(fifth.history).toEqual(["m3", "a3", "m4", "a4", "m5"]);
        expect(fifth.input.canonicalHistoryStartRequestId).toBe(third.input.requestId);
        await finish();
        f.setMaxAge(undefined);
        expect((await send(3_700)).history).toEqual(["m3", "a3", "m4", "a4", "m5", "a5", "m6"]);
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
        await send(1_000);
        await finish();
        await send(1_900);
        await finish();
        expect((await send(2_800)).history).toEqual(["m1", "a1", "m2", "a2", "m3"]);
        await finish();
        f.setNow(3_700);
        expect(value(f.execution.context("owner", f.thread.id))).toMatchObject({
          firstTurnPosition: 0,
        });
        const fresh = await send(5_601);
        expect(fresh.history).toEqual(["m4"]);
        await finish();
        expect((await send(5_700)).history).toEqual(["m4", "a4", "m5"]);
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
      expect(value(f.execution.context("owner", f.thread.id)).hasSummary).toBe(true);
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

  test.each<Mode>(["turn", "full", "mixed"])(
    "warns when a lost transcript inside the history empties it, with %s rows",
    async (mode) => {
      const { f, finish, send } = harness(mode);
      try {
        const inputs = [];
        for (const at of [1_000, 2_000, 3_000]) {
          inputs.push((await send(at)).input);
          await finish();
        }
        // Full rows need an earlier turn only when the selection starts after it.
        if (mode === "full") f.setMaxAge(2_500);
        const lost = inputs[mode === "mixed" ? 1 : 0]!;
        const read = f.transcripts.getRequestTranscript.bind(f.transcripts);
        const transcripts = spyOn(f.transcripts, "getRequestTranscript").mockImplementation(
          (input) => (input.requestId === lost.requestId ? Result.ok(null) : read(input)),
        );
        value(f.execution.context("owner", f.thread.id));
        expect(f.warnings).toEqual([]);
        expect((await send(4_000)).history).toEqual(["m4"]);
        transcripts.mockRestore();
        expect(f.warnings.map(({ message }) => message)).toEqual([
          "Native prompt has no earlier history",
        ]);
        expect(f.warnings[0]?.error.message).toContain(lost.requestId);
      } finally {
        f.close();
      }
    },
  );

  test("a lost transcript of the latest turn fails the next message", async () => {
    const { f, finish, send } = harness("turn");
    try {
      const { input } = await send(1_000);
      await finish();
      const transcripts = spyOn(f.transcripts, "getRequestTranscript").mockReturnValue(
        Result.ok(null),
      );
      const published = f.published.length;
      const next = await send(2_000);
      transcripts.mockRestore();
      expect(input.state).toBe("admitted");
      expect(next.input.state).toBe("failed");
      expect(f.published).toHaveLength(published);
      expect(f.warnings.map(({ error }) => error.message)).toEqual([
        "The retained canonical transcript is unavailable",
      ]);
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
        turnIds.push(value(f.store.getInput(receipt.inputId))?.turnId);
        value(await f.execution.kick(f.thread.id));
        const request = f.request();
        const published = storedMessagesV1Schema.parse(f.published.at(-1)!.data.messages);
        histories.push(normalized(published));
        let all: StoredMessageV1[] = [...published];
        if (scenario.steer && turn === 2) {
          f.submit("steering", "steer");
          value(await f.execution.kick(f.thread.id));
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
        value(
          f.transcripts.saveRequestTranscript({
            ...request,
            requestClient: "native",
            messages,
            ...(checkpoint && !scenario.failed
              ? { contextMeta: { type: "compaction", formatVersion: 1 } as const }
              : {}),
          }),
        );
        const outcome =
          scenario.failed && turn === 3 ? "failed" : turn === 5 ? "cancelled" : "completed";
        value(await f.execution.runnerLifecycle.settled(request, outcome));
        if (scenario.rewind && turn === 4) {
          const thread = value(f.store.getThreadRecord(f.thread.id));
          value(
            await f.execution.rewind("owner", {
              threadId: f.thread.id,
              commandId: crypto.randomUUID(),
              turnId: turnIds[2]!,
              historyGeneration: thread.historyGeneration,
              revision: thread.revision,
            }),
          );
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
