import { describe, expect, it } from "bun:test";
import { MessageFlags, SnowflakeUtil } from "discord.js";
import { formatDiscordMessageRequestId } from "@stanley2058/lilac-surface-contracts/request-ids";
import type { SurfaceOutputPart } from "@stanley2058/lilac-surface-contracts/adapter";
import { DiscordOutputStream } from "../../src/output/discord-output-stream";
import {
  contentFromOptions,
  createFakeDiscordClient,
  embedDescriptionsFromOptions,
  hasFiles,
  makeAttachment,
  resultValue,
} from "./discord-output-stream-fixture";

type StreamDeps = ConstructorParameters<typeof DiscordOutputStream>[0];

const tool: SurfaceOutputPart = {
  type: "tool.status",
  update: { toolCallId: "call", display: "bash ls", status: "start" },
};
const commentary: SurfaceOutputPart = {
  type: "text.delta",
  delta: "Looking into it.",
  phase: "commentary",
};
const flagsOf = (options: unknown) => (options as { flags?: number }).flags;

function delayedOutput(
  overrides: Partial<StreamDeps> = {},
  failures?: Parameters<typeof createFakeDiscordClient>[0],
) {
  const discord = createFakeDiscordClient(failures);
  const timers: { fire(): void; delayMs: number; cancelled: boolean }[] = [];
  const out = new DiscordOutputStream({
    client: discord.client,
    sessionRef: { platform: "discord", channelId: "chan" },
    opts: { requestStartedAtMs: Date.now() },
    useSmartSplitting: false,
    outputMode: "preview",
    outputPreviewModeFinalStyle: "plain",
    outputPreviewModeFinalText: "flat",
    outputPreviewDelayMs: { withCommentary: 60_000, withoutCommentary: 90_000 },
    outputNotification: true,
    reasoningDisplayMode: "none",
    workingIndicators: ["Working"],
    scheduleTimeout: (fire, delayMs) => {
      const timer = { fire, delayMs, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    ...overrides,
  });
  const push = async (part: SurfaceOutputPart) => resultValue(await out.push(part));
  const delaysInSeconds = () => timers.map((timer) => Math.round(timer.delayMs / 1_000));
  return { ...discord, out, push, timers, delaysInSeconds };
}

const startedAgo = (seconds: number) => ({
  opts: { requestStartedAtMs: Date.now() - seconds * 1_000 },
});

describe.concurrent("preview delay", () => {
  it("posts only the final reply when the run ends before the preview is due", async () => {
    const { out, push, operations, timers, deletedMessageIds } = delayedOutput();

    await push(tool);
    await push({ type: "text.delta", delta: "Done.", phase: "final_answer" });
    const result = resultValue(await out.finish());

    expect(operations.map((op) => [op.kind, contentFromOptions(op.options)])).toEqual([
      ["send", "Done."],
    ]);
    expect(result.created.map((ref) => ref.messageId)).toEqual([operations[0]!.messageId]);
    expect(deletedMessageIds).toEqual([]);
    expect(timers.map((timer) => timer.cancelled)).toEqual([true]);
  });

  it("waits 90 seconds without commentary, and 60 seconds with it", async () => {
    const { push, operations, timers, delaysInSeconds } = delayedOutput();

    await push(tool);
    await push(tool);
    await push(commentary);

    expect(delaysInSeconds()).toEqual([90, 60]);
    expect(timers.map((timer) => timer.cancelled)).toEqual([true, false]);
    expect(operations).toEqual([]);
  });

  it.each([
    ["commentary at 59 seconds", 59, commentary, 0],
    ["commentary at 61 seconds", 61, commentary, 1],
    ["a tool call at 61 seconds", 61, tool, 0],
    ["a tool call at 91 seconds", 91, tool, 1],
  ] as const)("on %s", async (_name, seconds, part, previews) => {
    const { out, push, operations } = delayedOutput(startedAgo(seconds));

    await push(part);
    const shown = operations.filter((op) => op.kind === "send").length;
    await out.abort("skip");

    expect(shown).toBe(previews);
  });

  it("posts one silent preview when the timer and a push coincide, then a final reply that notifies", async () => {
    const { out, push, operations, timers, createdMessageIds, deletedMessageIds } = delayedOutput(
      startedAgo(75),
    );

    await push(tool);
    timers[0]!.fire();
    await push(commentary);
    await push({ type: "text.delta", delta: "Done.", phase: "final_answer" });
    resultValue(await out.finish());

    const sends = operations.filter((op) => op.kind === "send");
    expect(sends.map((op) => flagsOf(op.options))).toEqual([
      MessageFlags.SuppressNotifications,
      undefined,
    ]);
    expect(deletedMessageIds).toEqual(createdMessageIds.slice(0, 1));
  });

  it("counts from the message that asked, but not from the origin of a job wake", async () => {
    const messageId = SnowflakeUtil.generate({ timestamp: Date.now() - 50_000 }).toString();
    const requestId = formatDiscordMessageRequestId({ channelId: "chan", messageId });
    const asked = delayedOutput({ opts: { requestId, requestStartedAtMs: Date.now() } });
    const woken = delayedOutput({
      opts: { requestId: `${requestId}:wake:job`, requestStartedAtMs: Date.now() },
    });

    await asked.push(tool);
    await woken.push(tool);

    expect(asked.delaysInSeconds()).toEqual([40]);
    expect(woken.delaysInSeconds()).toEqual([90]);
  });

  it("edits a recovered preview at once", async () => {
    const { push, out, operations, createdMessageIds, deletedMessageIds, client } = delayedOutput(
      startedAgo(100),
    );
    await push(tool);
    const recovered = delayedOutput({
      client,
      opts: {
        requestStartedAtMs: Date.now(),
        resumeAt: { platform: "discord", channelId: "chan", messageId: createdMessageIds[0]! },
      },
    });
    await out.abort("skip");
    const before = operations.length;

    await recovered.push(tool);

    expect(operations.slice(before).map((op) => [op.kind, op.messageId])).toEqual([
      ["edit", createdMessageIds[0]!],
    ]);
    expect(recovered.timers).toEqual([]);
    await recovered.push({ type: "text.delta", delta: "Done." });
    resultValue(await recovered.out.finish());
    expect(deletedMessageIds).toEqual([createdMessageIds[0]!]);
  });

  it.each(["flat", "reply-chain"] as const)(
    "shows a cancel before the preview is due with %s final text",
    async (outputPreviewModeFinalText) => {
      const { out, push, operations } = delayedOutput({ outputPreviewModeFinalText });
      await push(tool);

      expect((await out.abort("cancel")).status).toBe("ok");

      expect(operations.filter((op) => op.kind === "send")).toHaveLength(1);
      const descriptions = operations.flatMap((op) => embedDescriptionsFromOptions(op.options));
      expect(descriptions.at(-1)).toBe("Cancelled.");
    },
  );

  it("shows a cancel before any output, and after the text that nobody saw", async () => {
    const answer: SurfaceOutputPart = {
      type: "text.delta",
      delta: "Half an",
      phase: "final_answer",
    };
    for (const [parts, shown] of [
      [[], "Cancelled."],
      [[commentary], "Looking into it.\n\nCancelled."],
      [[answer], "Half an\n\nCancelled."],
    ] as const) {
      const { out, push, operations } = delayedOutput();
      for (const part of parts) await push(part);
      await out.abort("cancel");
      const descriptions = operations.flatMap((op) => embedDescriptionsFromOptions(op.options));
      expect(descriptions.at(-1)).toBe(shown);
    }
  });

  it.each([
    ["nothing", 1, []],
    ["a part", 2, ["Done."]],
  ])("shows a cancel after %s of the final reply was posted", async (_name, failSendAt, posted) => {
    const waiting = Promise.withResolvers<void>();
    const { out, push, operations } = delayedOutput(
      {
        retryClock: {
          now: () => 0,
          sleep: () => {
            waiting.resolve();
            return new Promise(() => {});
          },
        },
      },
      { failSendAt },
    );
    await push({
      type: "text.delta",
      delta: `Done.${" word".repeat(600)}`,
      phase: "final_answer",
    });
    const finished = out.finish();
    await waiting.promise;

    await out.abort("cancel");

    expect((await finished).status).toBe("error");
    const descriptions = operations.flatMap((op) => embedDescriptionsFromOptions(op.options));
    expect(descriptions.at(-1)).toBe("Cancelled.");
    expect(descriptions.join()).not.toContain("Done.");
    const replies = operations.flatMap((op) => contentFromOptions(op.options) ?? []);
    expect(replies.map((text) => text.slice(0, 5))).toEqual(posted);
  });

  it.each(["reanchor", "reanchor_interrupt"])(
    "posts no placeholder on a %s before the preview is due",
    async (reason) => {
      const { out, push, operations, timers } = delayedOutput();
      await push(tool);

      expect((await out.abort(reason)).status).toBe("ok");

      expect(operations).toEqual([]);
      expect(timers[0]!.cancelled).toBe(true);
    },
  );

  it("keeps text and attachments on a reanchor before the preview is due", async () => {
    const withText = delayedOutput(
      { retryClock: { now: () => 0, sleep: async () => {} } },
      { failSendAt: 1 },
    );
    await withText.push(commentary);
    await withText.push({
      type: "text.delta",
      delta: ` ${"word ".repeat(600)}Half an`,
      phase: "final_answer",
    });
    await withText.push({ type: "attachment.add", attachment: makeAttachment(2) });
    await withText.out.abort("reanchor");
    const withFile = delayedOutput();
    await withFile.push({ type: "attachment.add", attachment: makeAttachment(1) });
    await withFile.out.abort("reanchor");

    const texts = withText.operations.map((op) => contentFromOptions(op.options) ?? "");
    expect(texts).toHaveLength(2);
    expect(texts[0]).toStartWith("Looking into it. word");
    expect(texts[1]).toEndWith("Half an");
    expect(withText.operations.map((op) => hasFiles(op.options))).toEqual([false, true]);
    expect(withText.operations.map((op) => flagsOf(op.options))).toEqual([
      MessageFlags.SuppressNotifications,
      MessageFlags.SuppressNotifications,
    ]);
    expect(withFile.operations.some((op) => hasFiles(op.options))).toBe(true);
  });

  it("posts nothing after a skipped or failed run", async () => {
    for (const reason of ["skip", "failed", "superseded"]) {
      const { out, push, operations, timers } = delayedOutput();
      await push(commentary);
      await out.abort(reason);
      expect(operations).toEqual([]);
      expect(timers.map((timer) => timer.cancelled)).toEqual([true]);
    }
  });

  it("removes a preview whose creation answer was lost", async () => {
    const { out, push, createdMessageIds, deletedMessageIds } = delayedOutput(startedAgo(100), {
      loseSendAnswerAt: 1,
    });
    await push({ type: "text.delta", delta: "Done.", phase: "final_answer" });

    resultValue(await out.finish());

    expect(createdMessageIds).toHaveLength(2);
    expect(deletedMessageIds).toEqual([createdMessageIds[0]!]);
  });

  it("does not delay or silence inline output", async () => {
    const { out, push, operations } = delayedOutput({ outputMode: "inline" });

    await push({ type: "text.delta", delta: "Hello" });

    expect(operations.map((op) => [op.kind, flagsOf(op.options)])).toEqual([["send", undefined]]);
    resultValue(await out.finish());
  });
});
