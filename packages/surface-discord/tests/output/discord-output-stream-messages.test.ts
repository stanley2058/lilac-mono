import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { Colors } from "discord.js";
import type { SurfaceOutputPart } from "@stanley2058/lilac-surface-contracts/adapter";
import { AnswerMessages } from "@stanley2058/lilac-surface-contracts/answer-messages";
import type { MsgRef } from "@stanley2058/lilac-surface-contracts/types";
import { instantClock } from "../../../utils/tests/instant-clock";
import type { DiscordOutputStream } from "../../src/output/discord-output-stream";
import {
  contentFromOptions,
  createFakeDiscordClient,
  createTestOutput,
  embedDescriptionsFromOptions,
  makeAttachment,
  uploadedFileNames,
} from "./discord-output-stream-fixture";

type Failures = Parameters<typeof createFakeDiscordClient>[0];

/** Outputs of one answer. Each is what a start of Core, or a message that steers the run, begins. */
function answer(
  outputMode: "inline" | "preview",
  failures: NonNullable<Failures> = {},
  finalStyle: "plain" | "embed" = "plain",
) {
  const discord = createFakeDiscordClient(failures);
  let messages = new AnswerMessages();
  let mayBePosted = false;
  let mode = outputMode;
  let withoutPreview = false;
  let repeatedText: string | undefined;
  let mayLackFiles = false;
  const output = (lane = 0, replyTo?: MsgRef, resumeAt?: MsgRef) =>
    createTestOutput(discord.client, {
      outputMode: mode,
      outputPreviewModeFinalStyle: finalStyle,
      retryClock: instantClock(),
      opts: {
        messages,
        mayBePosted,
        withoutPreview,
        repeatedText,
        mayLackFiles,
        lane,
        replyTo,
        ...(resumeAt ? { resumeAt } : {}),
        requestId: "discord:chan:request",
      },
    });
  const shown = () =>
    discord.createdMessageIds
      .filter((id) => !discord.deletedMessageIds.includes(id))
      .map((id) => {
        const { options } = discord.operations.findLast(
          (operation) =>
            operation.messageId === id &&
            (contentFromOptions(operation.options) !== undefined ||
              embedDescriptionsFromOptions(operation.options).length > 0),
        )!;
        return contentFromOptions(options) ?? embedDescriptionsFromOptions(options).join("");
      });
  return {
    ...discord,
    failures,
    output,
    shown,
    hidePreviews: () => {
      withoutPreview = true;
    },
    recheckDelayMs: () => messages.recheckDelayMs(),
    /** A later start of Core finds nothing in the store, and knows only that. A transcript can name messages. */
    restartWithoutRecords: (linked: readonly MsgRef[] = []) => {
      messages = new AnswerMessages();
      messages.discardUnrecorded(linked);
      mayBePosted = true;
    },
    /** Redis has lost the files of the answer, and the store has only its text. */
    forgetFiles: () => {
      mayLackFiles = true;
    },
    forgetFinal: () => {
      messages = new AnswerMessages(messages.list().filter(({ part }) => part !== "final:0"));
    },
    /** The output of an earlier run is there, although no record of its messages is. */
    repeat: (value: string) => {
      repeatedText = value;
    },
    /** A later start of Core knows the records, and shows its output in this mode. */
    restartIn: (outputMode: "inline" | "preview") => {
      messages = new AnswerMessages(messages.list());
      mayBePosted = true;
      mode = outputMode;
    },
    /** Leaves what a later start of Core finds in the store. */
    restart: ({ afterMs = 0 } = {}) => {
      messages = new AnswerMessages(
        messages.list().map((message) => ({ ...message, createdAt: message.createdAt - afterMs })),
      );
    },
  };
}

const text = (value: string): SurfaceOutputPart => ({ type: "text.set", text: value });

async function show(out: DiscordOutputStream, ...parts: readonly SurfaceOutputPart[]) {
  for (const part of parts) (await out.push(part)).unwrap();
}

describe.concurrent("the messages of a Discord answer", () => {
  it("keeps the complete inline answer while replay catches up", async () => {
    const started = answer("inline");
    const first = started.output();
    await show(first, text("The full answer. An error occurred."));
    (await first.finish()).unwrap();

    started.restartIn("inline");
    const again = started.output();
    await show(again, text("The full ans"));
    expect(started.shown()).toEqual(["The full answer. An error occurred."]);
    expect(started.messagesWithButton()).toEqual([]);
    await show(again, text("The full answer. An error occurred."));
    (await again.finish()).unwrap();
    expect(started.shown()).toEqual(["The full answer. An error occurred."]);
  });

  it("keeps a completed inline reply when a late cancel sees stale cached progress", async () => {
    const started = answer("inline");
    const first = started.output();
    await show(first, text("Done."));
    const cachedEmbeds = started.embedsOf("m_1");
    (await first.finish()).unwrap();

    started.restartIn("inline");
    const again = started.output();
    await show(again, text("Done."));
    started.failures.cachedEmbeds = cachedEmbeds;
    (await again.abort("cancel")).unwrap();

    expect(started.createdMessageIds).toEqual(["m_1"]);
    expect(started.deletedMessageIds).toEqual([]);
    expect(started.shown()).toEqual(["Done."]);
  });

  it("does not send progress-only edits over recovered inline text", async () => {
    const started = answer("inline");
    await show(started.output(), text("Already visible"));
    const writes = started.operations.length;
    started.restartIn("inline");
    const again = started.output();
    await show(again, {
      type: "tool.status",
      update: { toolCallId: "1", status: "start", display: "read" },
    });
    expect(started.operations).toHaveLength(writes);
    await show(again, text("Already visible and complete."));
    const { last } = (await again.finish()).unwrap();
    // A delayed edit from the previous process can still reach the old ID.
    expect(last.messageId).not.toBe("m_1");
    expect(started.deletedMessageIds).toEqual(["m_1"]);
    expect(started.shown()).toEqual(["Already visible and complete."]);
  });

  it("clears the stale progress marker when the stored end is already visible", async () => {
    const started = answer("inline");
    await show(started.output(), text("Cancelled."));
    expect(started.shown()).toEqual(["Cancelled. ⚪"]);
    started.restartIn("inline");
    (await started.output().abort("skip")).unwrap();
    expect(started.shown()).toEqual(["Cancelled."]);
    expect(started.messagesWithButton()).toEqual([]);
  });

  it("keeps recovered inline text until the new message can be posted", async () => {
    const started = answer("inline");
    await show(started.output(), text("Partial"));
    started.restartIn("inline");
    started.failures.sendFailure = Object.assign(new Error("refused"), { status: 403 });
    const failed = started.output();
    await show(failed, text("Partial and complete"));
    expect((await failed.finish()).isErr()).toBe(true);
    (await failed.abort("failed")).unwrap();
    expect(started.shown()).toEqual(["Partial ⚪"]);
    expect(started.recheckDelayMs()).not.toBeNull();

    started.failures.sendFailure = undefined;
    started.restartIn("inline");
    const again = started.output();
    await show(again, text("Partial and complete"));
    (await again.finish()).unwrap();
    expect(started.shown()).toEqual(["Partial and complete"]);
  });

  it("reclaims a replacement reply after the stored ID was deleted and restores its files", async () => {
    const started = answer("preview");
    const replyTo: MsgRef = { platform: "discord", channelId: "chan", messageId: "question" };
    started.hidePreviews();
    const first = started.output(0, replyTo);
    await show(first, text("Done."), { type: "attachment.add", attachment: makeAttachment(1) });
    const posted = (await first.finish()).unwrap().last;
    const messages = new AnswerMessages();
    messages.adopt("final:0", { ...replyTo, messageId: "deleted" });
    const again = createTestOutput(started.client, {
      outputMode: "preview",
      outputPreviewModeFinalStyle: "plain",
      opts: { messages, replyTo, withoutPreview: true, mayBePosted: true },
    });
    await show(again, text("Done."), { type: "attachment.add", attachment: makeAttachment(2) });
    expect((await again.finish()).unwrap().last).toEqual(posted);
    expect(started.createdMessageIds).toEqual([posted.messageId]);
    expect(uploadedFileNames(started.operations.at(-1)!.options)).toEqual(["image-2.png"]);
  });

  it("keeps a discarded record until ownership can be checked", async () => {
    const started = answer("preview");
    started.hidePreviews();
    const first = started.output();
    await show(first, text("Done."));
    const posted = (await first.finish()).unwrap().last;
    const messages = new AnswerMessages();
    messages.discardUnrecorded([posted]);
    const discard = async (owner: "unread" | "other") => {
      const output = createTestOutput(started.client, {
        outputMode: "preview",
        opts: { messages, messageOwnership: () => owner },
      });
      (await output.abort("skip")).unwrap();
    };
    await discard("unread");
    expect(messages.list()).toHaveLength(1);
    expect(started.shown()).toEqual(["Done."]);
    await discard("other");
    expect(messages.list()).toHaveLength(0);
    expect(started.shown()).toEqual(["Done."]);
  });

  it("takes back a kept reply without posting a replacement", async () => {
    const started = answer("preview");
    const first = started.output();
    await show(first, text("Done."));
    const posted = (await first.finish()).unwrap().last;
    started.restartIn("preview");
    (await started.output().abort("cancel")).unwrap();
    started.restartIn("preview");
    started.hidePreviews();
    const again = started.output();
    await show(again, text("Done."));
    expect((await again.finish()).unwrap().last).toEqual(posted);
    expect(started.shown()).toEqual(["Done."]);
  });

  it.each(["nonce", "preview"] as const)(
    "keeps a final message when a discarded %s resolves to the same ID",
    async (source) => {
      const started = answer("preview");
      started.hidePreviews();
      const first = started.output();
      await show(first, text("Done."));
      const posted = (await first.finish()).unwrap().last;
      const { nonce: key } = started.sendAttempts[0] as { nonce: string };
      const messages = new AnswerMessages([
        source === "nonce"
          ? { key, part: null, createdAt: Date.now() }
          : { key, part: "final:0", createdAt: Date.now(), ref: posted },
      ]);
      const again = createTestOutput(started.client, {
        outputMode: "preview",
        outputPreviewModeFinalStyle: "plain",
        opts: {
          messages,
          mayBePosted: true,
          withoutPreview: true,
          resumeAt: source === "preview" ? posted : undefined,
        },
      });
      await show(again, text("Done."));
      expect((await again.finish()).unwrap().last).toEqual(posted);
      expect(started.shown()).toEqual(["Done."]);
      expect(messages.wasRemoved(posted)).toBe(false);
      expect(messages.recheckDelayMs()).toBeNull();
    },
  );

  it("finds a cleanup probe whose send response and nonce were both lost", async () => {
    const started = answer("preview", { loseSendAnswerAt: 2 });
    const deliver = async (messages: AnswerMessages) => {
      const output = createTestOutput(started.client, {
        outputMode: "preview",
        outputPreviewModeFinalStyle: "plain",
        opts: { requestId: "discord:chan:request", withoutPreview: true, messages },
      });
      await show(output, text("Done."));
      (await output.finish()).unwrap();
    };
    const messages = new AnswerMessages([{ key: "lost", part: null, createdAt: Date.now() }]);
    await deliver(messages);
    expect(messages.recheckDelayMs()).not.toBeNull();
    started.forgetNonces();
    const again = new AnswerMessages(
      messages.list().map((row) => ({ ...row, createdAt: row.createdAt - 600_000 })),
    );
    await deliver(again);
    expect(started.shown()).toEqual(["Done."]);
    expect(again.recheckDelayMs()).toBeNull();
  });

  it("never turns a completed reply into a preview when Discord repeats its ID", async () => {
    const started = answer("preview");
    started.hidePreviews();
    const first = started.output();
    await show(first, text("Done."));
    const posted = (await first.finish()).unwrap().last;
    const { nonce: key } = started.sendAttempts[0] as { nonce: string };
    const messages = new AnswerMessages([
      { key, part: "preview:0:0", createdAt: Date.now() },
      { key: "found", part: "final:0", ref: posted, createdAt: Date.now() },
    ]);
    const again = createTestOutput(started.client, {
      outputMode: "preview",
      outputPreviewModeFinalStyle: "plain",
      opts: { messages, requestId: "discord:chan:request" },
    });
    await show(again, text("Partial"));
    expect(started.shown()).toEqual(["Done.", "Partial ⚪"]);
    await show(again, text("Done."));
    expect((await again.finish()).unwrap().last).toEqual(posted);
    expect(started.shown()).toEqual(["Done."]);
  });

  it("does not share a flat continuation between answers with the same middle text", async () => {
    const started = answer("preview");
    const deliver = async (name: string, mayBePosted: boolean, own: readonly MsgRef[] = []) => {
      const out = createTestOutput(started.client, {
        outputMode: "preview",
        outputPreviewModeFinalStyle: "plain",
        outputPreviewModeFinalText: "flat",
        opts: {
          requestId: `discord:chan:${name}`,
          replyTo: { platform: "discord", channelId: "chan", messageId: name },
          withoutPreview: true,
          mayBePosted,
          messageOwnership: ({ messageId }) =>
            own.some((ref) => ref.messageId === messageId) ? "own" : "unknown",
        },
      });
      await show(
        out,
        text([`${name} `.repeat(300), "same ".repeat(900), `${name} `.repeat(90)].join("\n\n")),
      );
      return (await out.finish()).unwrap().created;
    };
    const first = await deliver("first", false);
    const second = await deliver("other", true);
    expect(first.length).toBeGreaterThanOrEqual(3);
    expect(second).toHaveLength(first.length);
    expect(new Set([...first, ...second].map(({ messageId }) => messageId)).size).toBe(
      first.length * 2,
    );
    expect(await deliver("other", true, second)).toEqual(second);
  });

  it("replaces every preview of an ended start with the answer", async () => {
    const { output, restart, shown, recheckDelayMs } = answer("preview");
    const first = output(0);
    await show(first, text("Half"));
    (await first.abort("reanchor")).unwrap();
    await show(output(1), text("Half an"));
    expect(shown()).toHaveLength(2);

    restart();
    const last = output(1);
    await show(last, text("Half an answer."));
    (await last.finish()).unwrap();

    expect(shown()).toEqual(["Half an answer."]);
    expect(recheckDelayMs()).toBeNull();
  });

  it.each([true, false])(
    "posts the answer although a preview above a steer has all of it, recorded: %p",
    async (isRecorded) => {
      const started = answer("preview", {}, "embed");
      const above = started.output(0);
      await show(above, text("Done."));
      (await above.abort("reanchor")).unwrap();
      await show(started.output(1), text("Done."));
      const previews = [...started.createdMessageIds];
      expect(previews).toHaveLength(2);

      if (isRecorded) started.restartIn("preview");
      else started.restartWithoutRecords();
      const last = started.output(1);
      await show(last, text("Done."));
      const { created } = (await last.finish()).unwrap();

      expect(previews).not.toContain(created.at(-1)!.messageId);
      expect(started.shown()).toContain("Done.");
      if (isRecorded) expect(started.shown()).toEqual(["Done."]);
    },
  );

  it("goes on with inline text above and below a steer, and removes what is too much", async () => {
    const { output, restart, shown, recheckDelayMs } = answer("inline");
    const above = output(0);
    await show(above, text("Above."));
    (await above.abort("reanchor")).unwrap();
    await show(output(1), text(`${"word ".repeat(1_500)}end`));

    restart();
    const aboveAgain = output(0);
    await show(aboveAgain, text("Above."));
    (await aboveAgain.abort("reanchor")).unwrap();
    const last = output(1);
    await show(last, text("Below."));
    (await last.finish()).unwrap();

    expect(shown()).toEqual(["Above.", "Below."]);
    expect(recheckDelayMs()).toBeNull();
  });

  it("removes them above a steer at once when the run takes the text back", async () => {
    const { output, restart, shown } = answer("inline");
    const above = output(0);
    await show(above, text("word ".repeat(1_500)));
    (await above.abort("reanchor")).unwrap();
    await show(output(1), text("Below"));

    restart();
    const corrected = output(0);
    await show(corrected, text(""));
    (await corrected.abort("reanchor")).unwrap();

    expect(shown()).toEqual(["*Steering...*", expect.stringContaining("Below")]);
  });

  it("removes the messages that a shorter inline text no longer needs", async () => {
    const { output, shown, createdMessageIds } = answer("inline");
    const out = output();
    await show(out, text("word ".repeat(1_500)));
    expect(createdMessageIds.length).toBeGreaterThan(1);

    await show(out, text("Done."));
    (await out.finish()).unwrap();

    expect(shown()).toEqual(["Done."]);
  });

  it("posts only the parts of a long answer that Discord does not have yet", async () => {
    const { output, restart, shown, createdMessageIds, failures } = answer("preview");
    const long = `${"first ".repeat(300)}\n\n${"second ".repeat(280)}`;
    failures.failReplyAt = 1;
    failures.replyFailure = Object.assign(new Error("refused"), { status: 403, code: 50_013 });
    const broken = output();
    await show(broken, text(long));
    expect((await broken.finish()).isErr()).toBe(true);
    const [, firstPart] = createdMessageIds;

    restart();
    const last = output();
    await show(last, text(long));
    const { created } = (await last.finish()).unwrap();

    expect(created[0]!.messageId).toBe(firstPart!);
    expect(shown()).toHaveLength(2);
    expect(shown().join("\n\n").replaceAll(/\s+/gu, " ").trim()).toBe(
      long.replaceAll(/\s+/gu, " ").trim(),
    );
  });

  it("finds a message whose creation no start has heard of, and removes it", async () => {
    const { output, restart, shown, sendAttempts, createdMessageIds } = answer("preview", {
      loseSendAnswerAt: 1,
    });
    await show(output(), text("Half"));
    expect(createdMessageIds).toHaveLength(1);

    restart();
    const last = output();
    await show(last, text("Done."));
    (await last.finish()).unwrap();

    const noncesOf = (attempts: readonly unknown[]) =>
      attempts.map((options) => (options as { nonce?: string }).nonce);
    expect(new Set(noncesOf(sendAttempts)).size).toBeLessThan(sendAttempts.length);
    expect(shown()).toEqual(["Done."]);
  });

  describe("when Discord has forgotten the nonce of a message that no start has heard of", () => {
    const afterAnOutage = async (outputMode: "inline" | "preview") => {
      const started = answer(outputMode, { loseSendAnswerAt: 1 });
      await show(started.output(), text("Half"));
      expect(started.shown()).toHaveLength(1);
      started.forgetNonces();
      started.restart({ afterMs: 15 * 60_000 });
      return started;
    };

    it.each(["inline", "preview"] as const)("goes on with it in %s mode", async (outputMode) => {
      const { output, shown, createdMessageIds } = await afterAnOutage(outputMode);

      const out = output();
      await show(out, text("Half an"));
      expect(createdMessageIds).toHaveLength(1);
      await show(out, text("Done."));
      (await out.finish()).unwrap();

      expect(shown()).toEqual(["Done."]);
    });

    describe.each(["plain", "embed"] as const)("and it is the final %s reply", (finalStyle) => {
      const long = `${"first ".repeat(700)}\n\n${"second ".repeat(250)}`;
      const afterAnOutageOf = async (value: string, hasPreview = true, sent?: string) => {
        const started = answer("preview", {}, finalStyle);
        if (sent !== undefined) {
          const ofAgent = createTestOutput(started.client, { outputMode: "inline" });
          (await ofAgent.sendPlain(sent, [])).unwrap();
        }
        if (!hasPreview) started.hidePreviews();
        const first = started.output();
        await show(first, text(value));
        started.failures.loseSendAnswerAt = started.sendAttempts.length + 1;
        // Core stops before the reply is tried again.
        started.failures.onSend = (attempt) => {
          if (attempt > started.failures.loseSendAnswerAt!) throw new Error("Core has stopped");
        };
        expect((await first.finish()).isErr()).toBe(true);
        expect(started.shown()).toHaveLength((hasPreview ? 2 : 1) + (sent === undefined ? 0 : 1));
        started.failures.onSend = undefined;
        started.forgetNonces();
        started.restart({ afterMs: 15 * 60_000 });
        return started;
      };

      it("keeps the whole of a short answer when a user cancels", async () => {
        const { output, shown, recheckDelayMs } = await afterAnOutageOf("Done and dusted.");

        const again = output();
        await show(again, text("Done and dusted."));
        (await again.abort("cancel")).unwrap();

        expect(shown()).toEqual(["Done and dusted."]);
        expect(recheckDelayMs()).toBeNull();
      });

      it("removes the first part of a long answer when a user cancels", async () => {
        const { output, shown, createdMessageIds, deletedMessageIds, recheckDelayMs } =
          await afterAnOutageOf(long);

        const again = output();
        await show(again, text(long));
        (await again.abort("cancel")).unwrap();

        expect(shown()).toHaveLength(1);
        expect(deletedMessageIds).toEqual([createdMessageIds[1]!]);
        expect(recheckDelayMs()).toBeNull();
      });

      it("keeps its record until Discord lets a cancel look for it", async () => {
        const started = await afterAnOutageOf("Done and dusted.", false);

        started.failures.messageFetchFailures = [
          Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
        ];
        const again = started.output();
        await show(again, text("Done and dusted."));
        (await again.abort("cancel")).unwrap();
        expect(started.recheckDelayMs()).not.toBeNull();

        started.restart();
        const last = started.output();
        await show(last, text("Done and dusted."));
        (await last.abort("cancel")).unwrap();
        expect(started.shown()).toEqual(["Done and dusted."]);
        expect(started.recheckDelayMs()).toBeNull();
      });

      it("leaves what an agent has sent itself when a user cancels", async () => {
        const { output, shown } = await afterAnOutageOf(long, true, "first");

        const again = output();
        await show(again, text(long));
        (await again.abort("cancel")).unwrap();

        expect(shown()).toHaveLength(2);
        expect(shown()).toContain("first");
      });
    });

    it("finds it below the message it replies to when many others came since", async () => {
      const { failures, output, shown } = await afterAnOutage("preview");
      failures.behindOthers = true;

      const out = output(0, { platform: "discord", channelId: "chan", messageId: "m_question" });
      await show(out, text("Done."));
      (await out.finish()).unwrap();

      expect(shown()).toEqual(["Done."]);
    });

    it("removes it when the answer has moved below a steer since", async () => {
      const { output, shown } = await afterAnOutage("preview");

      const below = output(1);
      await show(below, text("Done."));
      expect(shown()).toHaveLength(2);
      (await below.finish()).unwrap();

      expect(shown()).toEqual(["Done."]);
    });

    it("leaves the message of another request alone", async () => {
      const { client, output, shown } = await afterAnOutage("preview");
      const other = createTestOutput(client, {
        outputMode: "preview",
        opts: { requestId: "discord:chan:other" },
      });
      await show(other, text("Other"));

      const out = output();
      await show(out, text("Done."));
      (await out.finish()).unwrap();

      expect(shown()).toHaveLength(2);
      expect(shown()[0]).toStartWith("Other");
      expect(shown()[1]).toBe("Done.");
    });
  });

  describe("when no record of the answer is left", () => {
    const question: MsgRef = { platform: "discord", channelId: "chan", messageId: "m_question" };
    const long = `${"first ".repeat(300)}\n\n${"second ".repeat(280)}`;

    async function finish(out: DiscordOutputStream, value: string) {
      await show(out, text(value));
      (await out.push({ type: "attachment.add", attachment: makeAttachment(1) })).unwrap();
      return await out.finish();
    }

    it("reads nothing for an answer that no earlier start has begun", async () => {
      const { channelReads, output } = answer("preview");
      (await finish(output(0, question), long)).unwrap();
      expect(channelReads).toEqual([]);
    });

    it.each(["plain", "embed"] as const)("keeps a posted %s reply", async (finalStyle) => {
      const started = answer("preview", {}, finalStyle);
      (await finish(started.output(0, question), long)).unwrap();
      const shown = started.shown();
      const created = started.createdMessageIds.length;

      started.restartWithoutRecords();
      const again = started.output(0, question);
      (await finish(again, long)).unwrap();

      expect(started.shown()).toEqual(shown);
      expect(started.createdMessageIds.length - created).toBe(1);
      expect(started.recheckDelayMs()).toBeNull();
    });

    it.each([
      { said: "Done.", stays: true },
      { said: "Something else.", stays: false },
    ])(
      "makes no preview of a reply that only the transcript knows, before $said",
      async (input) => {
        const started = answer("preview");
        const first = started.output(0, question);
        await show(first, text("Done."));
        const posted = (await first.finish()).unwrap().last;

        started.restartWithoutRecords();
        const again = started.output(0, question, posted);
        await show(again, text("Half"));
        expect(started.shown()).toEqual(["Done.", "Half ⚪"]);
        await show(again, text(input.said));
        (await again.finish()).unwrap();

        expect(started.shown()).toEqual([input.said]);
        expect(started.deletedMessageIds.includes(posted.messageId)).toBe(!input.stays);
      },
    );

    it("posts only the parts that are missing", async () => {
      const failures: NonNullable<Failures> = {
        failReplyAt: 1,
        replyFailure: Object.assign(new Error("refused"), { status: 403, code: 50_013 }),
      };
      const started = answer("preview", failures);
      expect((await finish(started.output(0, question), long)).isErr()).toBe(true);

      started.restartWithoutRecords();
      (await finish(started.output(0, question), long)).unwrap();

      expect(started.shown()).toHaveLength(2);
      expect(started.shown()[0]).toStartWith("first");
      expect(started.shown()[1]).toStartWith("second");
    });

    it("deletes an inline answer before it shows the same one", async () => {
      const started = answer("inline");
      const first = started.output(0, question);
      await show(first, text("Done."));
      (await first.finish()).unwrap();

      started.restartWithoutRecords();
      const again = started.output(0, question);
      await show(again, text("Done."));
      (await again.finish()).unwrap();

      expect(started.shown()).toEqual(["Done."]);
    });

    it.each([
      { mode: "inline", ends: "finish", repeated: "Done.", shown: ["Other."] },
      { mode: "preview", ends: "finish", repeated: "Done.", shown: ["Other."] },
      { mode: "preview", ends: "finish", repeated: long, shown: ["Other."] },
      { mode: "inline", ends: "cancel", repeated: "Done.", shown: ["Other."] },
      { mode: "preview", ends: "cancel", repeated: "Done.", shown: ["Other."] },
      {
        mode: "preview",
        ends: "cancel",
        repeated: "Other. And more.",
        shown: ["Other. And more."],
      },
    ] as const)(
      "leaves one of two answers when a repeated run ends $mode with $ends",
      async ({ mode, ends, repeated, shown }) => {
        const started = answer(mode);
        (await finish(started.output(0, question), repeated)).unwrap();

        started.restartWithoutRecords();
        started.repeat(repeated);
        const again = started.output(0, question);
        await show(again, text("Other."));
        if (ends === "finish") (await again.finish()).unwrap();
        else (await again.abort("cancel")).unwrap();

        expect(started.shown()).toEqual([...shown]);
        expect(started.recheckDelayMs()).toBeNull();
      },
    );

    it.each(["inline", "preview"] as const)("keeps one %s message of a cancel", async (mode) => {
      const started = answer(mode);
      for (const _start of [1, 2]) {
        const out = started.output(0, question);
        await show(out, text("Half"));
        (await out.abort("cancel")).unwrap();
        started.restartWithoutRecords();
      }
      expect(started.shown()).toEqual(["Half"]);
    });

    it("deletes the live message of the start before", async () => {
      const started = answer("preview");
      await show(started.output(0, question), text("Half"));

      started.restartWithoutRecords();
      const again = started.output(1, question);
      (await finish(again, "Done.")).unwrap();

      expect(started.shown()).toEqual(["Done."]);
    });

    it("looks again when Discord does not answer once", async () => {
      const failures: NonNullable<Failures> = {};
      const started = answer("preview", failures);
      (await finish(started.output(0, question), "Done.")).unwrap();

      started.restartWithoutRecords();
      const again = started.output(0, question);
      failures.messageFetchFailures = [1, 2].map(() =>
        Object.assign(new Error("unavailable"), { status: 503 }),
      );
      (await finish(again, "Done.")).unwrap();

      expect(started.shown()).toEqual(["Done."]);
    });

    it("does not take the same text of another request or below another message", async () => {
      const started = answer("preview");
      const other: MsgRef = { ...question, messageId: "m_other" };
      (await finish(started.output(0, other), "Done.")).unwrap();
      const foreign = createTestOutput(started.client, {
        outputMode: "preview",
        outputPreviewModeFinalStyle: "plain",
        opts: { requestId: "discord:chan:foreign", replyTo: question },
      });
      (await finish(foreign, "Done.")).unwrap();
      const foreignIds = started.createdMessageIds.slice();
      expect(started.shown()).toHaveLength(2);

      const again = createTestOutput(started.client, {
        outputMode: "preview",
        outputPreviewModeFinalStyle: "plain",
        opts: {
          requestId: "discord:chan:request",
          replyTo: question,
          mayBePosted: true,
          isOfOtherRequest: ({ messageId }) => foreignIds.includes(messageId),
        },
      });
      (await finish(again, "Done.")).unwrap();

      expect(started.shown()).toEqual(["Done.", "Done.", "Done."]);
    });
  });

  describe("the only message that has the whole answer", () => {
    const refused = Object.assign(new Error("refused"), { status: 403, code: 50_013 });

    it.each(["failed", "timeout", "relay_start_failed"])(
      "stays when the output of a repeated run ends with %s",
      async (reason) => {
        const started = answer("preview");
        const first = started.output();
        await show(first, text("Done."));
        const posted = (await first.finish()).unwrap().last;

        started.restartWithoutRecords();
        const broken = started.output(0, undefined, posted);
        await show(broken, text("Do"));
        (await broken.abort(reason)).unwrap();
        expect(started.shown()[0]).toBe("Done.");
        expect(started.recheckDelayMs()).not.toBeNull();

        started.restart();
        const last = started.output();
        await show(last, text("Done again."));
        (await last.finish()).unwrap();
        expect(started.shown()).toEqual(["Done again."]);
        expect(started.recheckDelayMs()).toBeNull();
      },
    );

    it.each([true, false])("stays when a user cancels, recorded: %p", async (isRecorded) => {
      const started = answer("preview");
      const first = started.output();
      await show(first, text("Done and dusted."));
      const posted = (await first.finish()).unwrap().last;

      if (isRecorded) started.restart();
      else started.restartWithoutRecords();
      const again = started.output(0, undefined, isRecorded ? undefined : posted);
      await show(again, text("Done and"));
      (await again.abort("cancel")).unwrap();

      expect(started.shown()).toEqual(["Done and dusted."]);
      expect(started.recheckDelayMs()).toBeNull();
    });

    it("stays until an inline output shows the same", async () => {
      const failures: NonNullable<Failures> = {};
      const started = answer("inline", failures);
      const first = started.output();
      await show(first, text("Done."));
      (await first.finish()).unwrap();

      started.restartWithoutRecords();
      failures.sendFailure = refused;
      const broken = started.output();
      await broken.push(text("Done."));
      expect((await broken.finish()).isErr()).toBe(true);
      await broken.abort("failed");
      expect(started.shown()).toEqual(["Done."]);

      failures.sendFailure = undefined;
      const last = started.output();
      await show(last, text("Done."));
      (await last.finish()).unwrap();
      expect(started.shown()).toEqual(["Done."]);
      expect(started.recheckDelayMs()).toBeNull();
    });
  });

  it("removes the final reply of an ended start when the answer ends as a cancel", async () => {
    const { output, restart, shown, failures, recheckDelayMs } = answer("preview");
    failures.failReplyAt = 1;
    failures.replyFailure = Object.assign(new Error("refused"), { status: 403, code: 50_013 });
    const broken = output();
    const long = `${"first ".repeat(300)}\n\n${"second ".repeat(280)}`;
    await show(broken, text(long));
    expect((await broken.finish()).isErr()).toBe(true);
    expect(shown()).toHaveLength(2);

    restart();
    const last = output();
    await show(last, text(long));
    (await last.abort("cancel")).unwrap();

    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("second");
    expect(shown()[0]).not.toStartWith("first first");
    expect(recheckDelayMs()).toBeNull();
  });

  it.each([
    ["goes on", (out: DiscordOutputStream) => show(out, text("Half an"))],
    ["is cancelled", async (out: DiscordOutputStream) => (await out.abort("cancel")).unwrap()],
  ])("replaces a placeholder that nobody has heard of when the answer %s", async (_name, act) => {
    const { output, restart, operations, createdMessageIds } = answer("preview", {
      loseSendAnswerAt: 1,
    });
    await show(output(), { type: "text.delta", delta: "" });
    const contentsOf = () =>
      operations.flatMap(({ options }) =>
        options && typeof options === "object" && "content" in options ? [options.content] : [],
      );
    expect(contentsOf()).toEqual(["*Replying...*"]);

    restart();
    await act(output());

    expect(createdMessageIds).toHaveLength(1);
    expect(contentsOf().at(-1)).toBeNull();
  });

  it("comes back for a preview that Discord did not delete", async () => {
    const { output, restart, shown, messageFetchFailures, recheckDelayMs } = (() => {
      const messageFetchFailures: Error[] = [];
      return { messageFetchFailures, ...answer("preview", { messageFetchFailures }) };
    })();
    const out = output();
    await show(out, text("Done."));
    for (let attempt = 0; attempt < 20; attempt += 1)
      messageFetchFailures.push(Object.assign(new Error("Unavailable"), { status: 503 }));
    (await out.finish()).unwrap();
    expect(shown()).toHaveLength(2);
    expect(recheckDelayMs()).not.toBeNull();

    messageFetchFailures.length = 0;
    restart();
    const again = output();
    await show(again, text("Done."));
    (await again.finish()).unwrap();

    expect(shown()).toEqual(["Done."]);
    expect(recheckDelayMs()).toBeNull();
  });

  it("waits until Discord takes the edit of an inline answer, and posts no second one", async () => {
    let failingEdits = 0;
    const failures: NonNullable<Failures> = {
      onEdit: () => {
        failingEdits -= 1;
        failures.editFailure = failingEdits >= 0 ? { status: 503 } : undefined;
      },
    };
    const { output, restart, shown, createdMessageIds, recheckDelayMs } = answer(
      "inline",
      failures,
    );
    const first = output();
    await show(first, text("Done."));
    (await first.finish()).unwrap();

    restart();
    failingEdits = Number.POSITIVE_INFINITY;
    const broken = output();
    await broken.push(text("Done."));
    expect((await broken.finish()).isErr()).toBe(true);
    await broken.abort("failed");
    expect(createdMessageIds).toHaveLength(1);
    expect(recheckDelayMs()).not.toBeNull();

    restart();
    failingEdits = 6;
    const again = output();
    await again.push(text("Done."));
    (await again.finish()).unwrap();
    expect(createdMessageIds).toHaveLength(1);
    expect(shown()).toEqual(["Done."]);
  });

  it("goes on with an inline answer after an outage that outlasts the end of an output", async () => {
    const unavailable = () => Object.assign(new Error("Unavailable"), { status: 503 });
    const messageFetchFailures: Error[] = [];
    const failures: NonNullable<Failures> = { messageFetchFailures };
    const { output, restart, shown, operations } = answer("inline", failures);
    const first = output();
    await show(first, text("Done."));
    (await first.finish()).unwrap();

    restart();
    messageFetchFailures.push(...Array.from({ length: 40 }, unavailable));
    failures.sendFailure = unavailable();
    const broken = output();
    await broken.push(text("Done."));
    expect((await broken.finish()).isErr()).toBe(true);
    await broken.abort("failed");

    messageFetchFailures.length = 0;
    failures.sendFailure = undefined;
    restart();
    const again = output();
    await show(again, text("Done."));
    const { last } = (await again.finish()).unwrap();
    expect(last.messageId).toBe("m_1");
    expect(shown()).toEqual(["Done."]);
    const texts = operations
      .filter(({ messageId }) => messageId !== "m_1")
      .flatMap(({ options }) => embedDescriptionsFromOptions(options));
    expect(texts).toEqual([]);
  });

  const LOST_REST = "*The rest of this answer was lost.*";

  it.each(["inline", "preview"] as const)(
    "says below what an ended start left that the rest is lost: %s",
    async (outputMode) => {
      const { output, restart, embedsOf, operations, failures, recheckDelayMs } =
        answer(outputMode);
      await show(output(), text("Half an answer"));
      const left = embedsOf("m_1");
      restart();
      failures.editFailure = { status: 503 };
      (await output().abort("failed")).unwrap();
      expect(embedsOf("m_1")).toEqual(left);
      expect(recheckDelayMs()).not.toBeNull();

      restart();
      failures.editFailure = undefined;
      const before = operations.length;
      (await output().abort("failed")).unwrap();
      expect(operations.slice(before)).toMatchObject([
        { messageId: "m_1", options: { components: [] } },
      ]);
      const ended = [
        {
          description: "Half an answer",
          color: Colors.Blue,
          fields: [{ name: " ", value: LOST_REST }],
        },
      ];
      expect(embedsOf("m_1")).toEqual(ended);
      expect(recheckDelayMs()).toBeNull();

      restart();
      (await output().abort("failed")).unwrap();
      expect(operations).toHaveLength(before + 1);
    },
  );

  it.each<[string, SurfaceOutputPart, string]>([
    ["a code block", text("```ts\nhalf();\n```"), "```ts\nhalf();\n```"],
    [
      "only progress",
      { type: "tool.status", update: { toolCallId: "1", status: "start", display: "bash" } },
      LOST_REST,
    ],
  ])("leaves no sign of progress when the rest is lost after %s", async (_, written, kept) => {
    const { output, restart, embedsOf } = answer("inline");
    await show(output(), written);
    expect(embedsOf("m_1")).toMatchObject([{ color: Colors.Yellow }]);
    restart();
    (await output().abort("failed")).unwrap();
    expect(embedsOf("m_1")).toMatchObject([{ description: kept, color: Colors.Blue }]);
    expect(JSON.stringify(embedsOf("m_1"))).not.toContain("bash");
  });

  it("says once that the rest is lost when an answer takes several messages", async () => {
    const { output, restart, embedsOf, createdMessageIds } = answer("inline");
    await show(output(), text("word ".repeat(1_500)));
    const left = createdMessageIds.map((id) => embedsOf(id)[0]!);
    expect(left.length).toBeGreaterThan(1);
    restart();
    (await output().abort("failed")).unwrap();

    const ended = createdMessageIds.map((id) => embedsOf(id)[0]!);
    expect(ended.slice(0, -1)).toEqual(left.slice(0, -1));
    expect(ended.at(-1)).toMatchObject({ color: Colors.Blue, fields: [{ value: LOST_REST }] });
  });

  it("keeps a finished message as it is when the rest is lost", async () => {
    const { output, restart, embedsOf, operations, failures } = answer("inline");
    const first = output();
    await show(first, text("Done."));
    // The cache does not have the last edit.
    failures.cachedEmbeds = embedsOf("m_1");
    (await first.finish()).unwrap();
    const left = embedsOf("m_1");
    const before = operations.length;
    restart();
    (await output().abort("failed")).unwrap();
    expect(embedsOf("m_1")).toEqual(left);
    expect(operations).toHaveLength(before);
  });

  it("says that the answer is lost where an ended start had only begun to reply", async () => {
    const { output, restart, shown } = answer("preview");
    await show(output(), { type: "text.delta", delta: "" });
    expect(shown()).toEqual(["*Replying...*"]);
    restart();
    (await output().abort("failed")).unwrap();
    expect(shown()).toEqual([LOST_REST]);
  });

  it("finds a later part of a long inline answer whose creation no start has heard of", async () => {
    const { output, restart, createdMessageIds, shown } = answer("inline", {
      loseReplyAnswerAt: 1,
    });
    const long = `${"word ".repeat(1_500)}end`;
    await show(output(), text(long));
    expect(createdMessageIds).toHaveLength(2);

    restart({ afterMs: 15 * 60_000 });
    const last = output();
    await show(last, text(long));
    (await last.finish()).unwrap();

    expect(createdMessageIds).toHaveLength(2);
    expect(shown()).toHaveLength(2);
  });

  it("reclaims inline continuations when only the first chunk has a stored part", async () => {
    const started = answer("inline");
    const first = started.output();
    const content = "word ".repeat(2_000);
    await show(first, text(content));
    const { created } = (await first.finish()).unwrap();
    expect(created.length).toBeGreaterThan(2);
    const messages = new AnswerMessages();
    messages.adopt("text:0:0", created[0]!);
    messages.discardUnrecorded(created.slice(1));
    const again = createTestOutput(started.client, {
      outputMode: "inline",
      opts: { messages, requestId: "discord:chan:request", mayBePosted: true },
    });
    await show(again, text(content));
    expect((await again.finish()).unwrap().created).toEqual(created);
    expect(started.deletedMessageIds).toEqual([]);
  });

  it.each([true, false])(
    "keeps a long reply in order across replay, stale edit on its middle chunk: %p",
    async (stale) => {
      const started = answer("inline");
      const words = Array.from({ length: 1_200 }, (_, index) => `word${index}`);
      const content = words.join(" ");
      const first = started.output();
      await show(first, text(content));
      const { created } = (await first.finish()).unwrap();
      expect(created).toHaveLength(3);
      if (stale) {
        const middle = started.embedsOf(created[1]!.messageId)[0]!;
        middle.color = Colors.Yellow;
        middle.description = "Partial ⚪";
      }

      started.restartIn("inline");
      const again = started.output();
      const before = started.operations.length;
      await show(again, text(words.slice(0, 650).join(" ")));
      if (!stale) expect(started.operations).toHaveLength(before);
      await show(again, text(content));
      expect((await again.finish()).unwrap().created).toEqual(created);
      expect(started.shown().join(" ").split(/\s+/u)).toEqual(words);
    },
  );

  it.each(["finishes", "is cancelled"])(
    "removes the rest of an inline answer that is ahead of the text when the answer %s",
    async (end) => {
      const words = Array.from({ length: 1_500 }, (_, index) => `word${index}`);
      const whole = words.join(" ");
      const half = words.slice(0, 700).join(" ");
      const started = answer("inline");
      const first = started.output();
      await show(first, text(whole));
      (await first.finish()).unwrap();
      const ids = started.createdMessageIds.slice();
      expect(ids.length).toBeGreaterThan(2);

      // The database had refused the records, and the transcript knows all but the last message.
      started.restartWithoutRecords();
      const resumeAt = { platform: "discord", channelId: "chan", messageId: ids.at(-2)! } as const;
      const again = started.output(0, undefined, resumeAt);
      await show(again, text(half), text(whole));
      if (end === "finishes") (await again.finish()).unwrap();
      else (await again.abort("cancel")).unwrap();

      expect(started.shown().join(" ").split(/\s+/u)).toEqual(words);
    },
  );

  it.each([
    { steer: "after", below: 0, end: "finishes" },
    { steer: "after", below: 0, end: "is cancelled" },
    { steer: "in the middle of", below: 0.5, end: "finishes" },
    { steer: "in the middle of", below: 0.5, end: "is cancelled" },
  ])(
    "removes the rest of an inline answer when a steer comes $steer its text and the answer $end",
    async ({ below, end }) => {
      const words = Array.from({ length: 1_500 }, (_, index) => `word${index}`);
      const wordsTo = (count: number) => text(words.slice(0, count).join(" "));
      const started = answer("inline");
      const first = started.output();
      await show(first, wordsTo(1_500));
      (await first.finish()).unwrap();
      const refs = started.createdMessageIds.map(
        (messageId) => ({ platform: "discord", channelId: "chan", messageId }) as const,
      );
      const unrecorded = refs.at(-1)!;
      const wordsOfRest = started.shown().at(-1)!.split(/\s+/u).length;
      const above = words.length - Math.floor(wordsOfRest * below);
      expect(refs.length).toBeGreaterThan(2);

      // The database had refused the records, and the transcript knows all but the last message.
      started.restartWithoutRecords(refs.slice(0, -2));
      const again = started.output(0, undefined, refs.at(-2));
      await show(again, wordsTo(700), wordsTo(above));
      (await again.abort("reanchor")).unwrap();
      const last = started.output(1);
      await show(last, text([...words.slice(above), "Below"].join(" ")));
      if (end === "finishes") (await last.finish()).unwrap();
      else (await last.abort("cancel")).unwrap();

      expect(started.deletedMessageIds).toContain(unrecorded.messageId);
      const shownWords = started.shown().join(" ").split(/\s+/u);
      expect(shownWords.slice(0, words.length + 1)).toEqual([...words, "Below"]);
    },
  );

  it("keeps what an agent has sent as a reply to its own answer", async () => {
    const started = answer("inline");
    const first = started.output();
    await show(first, text("One and two."));
    const resumeAt = (await first.finish()).unwrap().last;
    const sent = createTestOutput(started.client, {
      outputMode: "preview",
      outputPreviewModeFinalStyle: "plain",
      opts: { replyTo: resumeAt },
    });
    await show(sent, text("two"));
    (await sent.finish()).unwrap();

    started.restartWithoutRecords();
    const again = started.output(0, undefined, resumeAt);
    await show(again, text("One and two."));
    (await again.finish()).unwrap();

    expect(started.shown()).toContain("two");
  });

  it("attaches a file once when Discord does not say whether it has it", async () => {
    const messageFetchFailures: Error[] = [];
    const failures: NonNullable<Failures> = { loseFileEditAnswer: true, messageFetchFailures };
    const { output, restart, operations, recheckDelayMs } = answer("inline", failures);
    const file: SurfaceOutputPart = { type: "attachment.add", attachment: makeAttachment(1) };
    const out = output();
    await show(out, text("Done."), file);
    messageFetchFailures.push(
      ...Array.from({ length: 40 }, () => Object.assign(new Error("Unavailable"), { status: 503 })),
    );
    expect((await out.finish()).isErr()).toBe(true);
    expect(recheckDelayMs()).not.toBeNull();

    messageFetchFailures.length = 0;
    restart();
    const again = output();
    await show(again, text("Done."), file);
    (await again.finish()).unwrap();

    expect(operations.flatMap(({ options }) => uploadedFileNames(options))).toEqual([
      "image-1.png",
    ]);
    expect(recheckDelayMs()).toBeNull();
  });

  describe.each(["inline", "preview"] as const)("a cancelled answer in %s mode", (mode) => {
    const files = [1, 2].map((index): SurfaceOutputPart => ({
      type: "attachment.add",
      attachment: makeAttachment(index),
    }));

    /** The relay looks at the answer again, with all that its run has written. */
    async function cancel(started: ReturnType<typeof answer>, count = files.length) {
      const { output, operations, deletedMessageIds } = started;
      const before = operations.length;
      const out = output();
      await show(out, text("Half"), ...files.slice(0, count));
      (await out.abort("cancel")).unwrap();
      const recheckDelayMs = started.recheckDelayMs();
      started.restartIn(mode);
      const added = operations
        .slice(before)
        .filter(({ messageId }) => !deletedMessageIds.includes(messageId))
        .flatMap(({ options }) => uploadedFileNames(options));
      return { added, comesBack: recheckDelayMs !== null };
    }

    it("gets its files once, however often the relay comes back to it", async () => {
      const started = answer(mode);
      expect((await cancel(started)).added).toEqual(["image-1.png", "image-2.png"]);
      expect((await cancel(started)).added).toEqual([]);
      expect((await cancel(started)).added).toEqual([]);
      expect(started.shown()).toHaveLength(1);
    });

    it("gets the file that it does not have yet when the relay comes back", async () => {
      const started = answer(mode);
      expect((await cancel(started, 1)).added).toEqual(["image-1.png"]);
      expect((await cancel(started)).added).toEqual(["image-2.png"]);
      expect((await cancel(started)).added).toEqual([]);
    });

    it.each<[string, NonNullable<Failures>]>([
      [
        "takes no file",
        { failReplyAt: 1, replyFailure: Object.assign(new Error("Unavailable"), { status: 503 }) },
      ],
      ["does not say whether it has them", { loseReplyAnswerAt: 1 }],
    ])("brings the relay back for its files when Discord %s", async (_name, failure) => {
      const failures: NonNullable<Failures> = { failEditWithFiles: true, ...failure };
      const started = answer(mode, failures);
      expect((await cancel(started)).comesBack).toBe(true);

      failures.failEditWithFiles = false;
      expect(await cancel(started)).toEqual({
        added: ["image-1.png", "image-2.png"],
        comesBack: false,
      });
      expect((await cancel(started)).added).toEqual([]);
    });

    it("does not bring the relay back when Discord refuses its files for good", async () => {
      const replyFailure = Object.assign(new Error("refused"), { status: 403, code: 50_013 });
      const started = answer(mode, { failEditWithFiles: true, failReplyAt: 1, replyFailure });
      expect((await cancel(started)).comesBack).toBe(false);
    });
  });

  it.each([
    { mode: "inline", isRecorded: true },
    { mode: "preview", isRecorded: true },
    { mode: "preview", isRecorded: false },
  ] as const)(
    "keeps the files that only the chat knows, $mode, recorded: $isRecorded",
    async ({ mode, isRecorded }) => {
      const started = answer(mode);
      const first = started.output();
      // More than one message can have.
      const files = Array.from({ length: isRecorded ? 12 : 1 }, (_, index) => ({
        type: "attachment.add" as const,
        attachment: makeAttachment(index),
      }));
      await show(first, text("Done."), ...files);
      (await first.finish()).unwrap();
      const left = () =>
        started.createdMessageIds.filter((id) => !started.deletedMessageIds.includes(id));
      const posted = left();

      if (isRecorded) started.restartIn(mode);
      else started.restartWithoutRecords();
      started.forgetFiles();
      const again = started.output();
      await show(again, text("Done."));
      const before = started.operations.length;
      (await again.finish()).unwrap();

      const clearsFiles = ({ options }: { options?: unknown }) =>
        (options as { attachments?: readonly unknown[] } | undefined)?.attachments?.length === 0;
      expect(started.operations.slice(before).filter(clearsFiles)).toEqual([]);
      expect(left()).toEqual(posted);
    },
  );

  it.each([
    { visible: 1, recovered: [2] },
    { visible: 1, recovered: [2, 3] },
    { visible: 1, recovered: [1, 2] },
    { visible: 10, recovered: [10, 11] },
    { visible: 12, recovered: [11, 13] },
  ])(
    "combines $visible visible files with a partial replay of $recovered",
    async ({ visible, recovered }) => {
      const started = answer("preview");
      started.hidePreviews();
      const post = async (indices: readonly number[]) => {
        const out = started.output();
        const files = indices.map((index): SurfaceOutputPart => ({
          type: "attachment.add",
          attachment: makeAttachment(index),
        }));
        await show(out, text("Done."), ...files);
        (await out.finish()).unwrap();
        started.restartIn("preview");
      };
      const original = Array.from({ length: visible }, (_, i) => i + 1);
      await post(original);
      started.forgetFiles();
      await post(recovered);
      await post(recovered);
      const files = started.attachedFiles();
      expect(files.every((batch) => batch.length <= 10)).toBe(true);
      expect(files.flat()).toEqual(
        [...new Set([...original, ...recovered])].map((index) => makeAttachment(index).filename),
      );
    },
  );

  it.each(["preview", "inline"] as const)(
    "checks later overflow replies before adding files during partial %s replay",
    async (mode) => {
      const started = answer(mode);
      started.hidePreviews();
      const large = new Uint8Array(13 * 1024 * 1024);
      const post = async (indices: number[]) => {
        const out = started.output();
        const files = indices.map((index): SurfaceOutputPart => ({
          type: "attachment.add",
          attachment:
            index <= 10 ? makeAttachment(index) : { ...makeAttachment(index), bytes: large },
        }));
        await show(out, text("Done."), ...files);
        (await out.finish()).unwrap();
        started.restartIn(mode);
      };
      await post(Array.from({ length: 12 }, (_, index) => index + 1));
      const before = started.attachedFiles();
      expect(before.map((files) => files.length)).toEqual([10, 1, 1]);
      started.forgetFiles();
      await post([12]);
      expect(started.attachedFiles()).toEqual(before);
      await post([12, 12]);
      await post([12, 12]);
      const names = started.attachedFiles().flat();
      expect(names.filter((name) => name === makeAttachment(12).filename)).toHaveLength(2);
      expect(names).toHaveLength(13);
    },
  );

  it.each([
    { count: 1, filesOnly: false },
    { count: 11, filesOnly: false },
    { count: 11, filesOnly: true },
  ])(
    "counts the $count uploads above an inline steer only for that lane, files only below: $filesOnly",
    async ({ count, filesOnly }) => {
      const started = answer("inline");
      const files = Array.from({ length: count }, (_, index): SurfaceOutputPart => ({
        type: "attachment.add",
        attachment: makeAttachment(index),
      }));
      const above = async () => {
        const first = started.output(0);
        await show(first, text("Above."), ...files);
        (await first.abort("reanchor")).unwrap();
      };
      await above();
      started.forgetFiles();
      for (let replay = 0; replay < 2; replay++) {
        started.restartIn("inline");
        await above();
        const below = started.output(1);
        if (!filesOnly) await show(below, text("Below."));
        await show(below, files.at(-1)!);
        (await below.finish()).unwrap();
        const shown = started.attachedFiles().flat();
        expect(shown).toHaveLength(count + 1);
        expect(shown.filter((name) => name === makeAttachment(count - 1).filename)).toHaveLength(2);
      }
    },
  );

  it("counts the whole preview answer when it moves below a steer", async () => {
    const started = answer("preview");
    started.hidePreviews();
    const files = Array.from({ length: 11 }, (_, index): SurfaceOutputPart => ({
      type: "attachment.add",
      attachment: makeAttachment(index),
    }));
    const first = started.output(0);
    await show(first, ...files);
    (await first.finish()).unwrap();
    const before = started.operations.length;
    started.restartIn("preview");
    started.forgetFiles();
    const moved = started.output(1);
    await show(moved, ...files);
    (await moved.finish()).unwrap();
    expect(started.operations).toHaveLength(before);
    expect(started.attachedFiles().flat()).toHaveLength(11);
  });

  it.each(["preview", "inline"] as const)(
    "uses the surviving overflow reply when the %s file-only final is gone",
    async (mode) => {
      const started = answer(mode);
      started.hidePreviews();
      const files = Array.from({ length: 11 }, (_, index): SurfaceOutputPart => ({
        type: "attachment.add",
        attachment: makeAttachment(index),
      }));
      const first = started.output();
      await show(first, ...files);
      const { created } = (await first.finish()).unwrap();
      expect(created).toHaveLength(2);
      await started.deleteMessage(created[0]!.messageId);
      started.forgetFiles();
      const before = started.operations.length;
      for (let replay = 0; replay < 2; replay++) {
        started.restartIn(mode);
        if (replay > 0) started.forgetFinal();
        const again = started.output();
        await show(again, files.at(-1)!);
        const result = (await again.finish()).unwrap();
        expect(started.operations).toHaveLength(before);
        expect(result.last).toEqual(created[1]!);
        expect(started.attachedFiles()).toEqual([[makeAttachment(10).filename]]);
        expect(started.recheckDelayMs()).toBeNull();
      }
    },
  );

  it("ends no second inline answer before the unrecorded one is gone", async () => {
    const messageFetchFailures: Error[] = [];
    const goneAtTheEnd: boolean[] = [];
    const failures: NonNullable<Failures> = { messageFetchFailures };
    const { output, restartWithoutRecords, shown, deletedMessageIds } = answer("inline", failures);
    const first = output();
    await show(first, text("Done."));
    (await first.finish()).unwrap();

    restartWithoutRecords();
    failures.onEdit = (options) => {
      const { components } = options as { components?: readonly unknown[] };
      if (components?.length === 0) goneAtTheEnd.push(deletedMessageIds.includes("m_1"));
    };
    messageFetchFailures.push(
      ...[1, 2, 3].map(() => Object.assign(new Error("Unavailable"), { status: 503 })),
    );
    const again = output();
    await again.push(text("Done."));
    (await again.finish()).unwrap();

    expect(shown()).toEqual(["Done."]);
    expect(goneAtTheEnd.length).toBeGreaterThan(0);
    expect(goneAtTheEnd).not.toContain(false);
  });

  it("comes back when it could not look for a preview that no record has", async () => {
    const messageFetchFailures: Error[] = [];
    const { output, restartWithoutRecords, recheckDelayMs } = answer("preview", {
      messageFetchFailures,
    });
    restartWithoutRecords();
    const out = output();
    messageFetchFailures.push(
      ...Array.from({ length: 40 }, () => Object.assign(new Error("Unavailable"), { status: 503 })),
    );
    await out.push(text("Half"));
    (await out.abort("failed")).unwrap();
    expect(recheckDelayMs()).not.toBeNull();
  });

  it("comes back for an edit that Discord can still apply later", async () => {
    const { output, failures, recheckDelayMs } = answer("inline");
    const out = output();
    await show(out, text("Half"));
    failures.editFailure = { code: "ECONNRESET" };
    await show(out, text("Half an"));
    (await out.abort("reanchor")).unwrap();

    failures.editFailure = undefined;
    const below = output(1);
    await show(below, text("answer."));
    (await below.finish()).unwrap();

    expect(recheckDelayMs()).toBeGreaterThan(60_000);
  });

  it("replaces a preview whose text the run has taken back when a user cancels", async () => {
    const { output, shown } = answer("preview");
    const out = output();
    await show(out, text("Taken back."), text(""));

    (await out.abort("cancel")).unwrap();

    expect(shown()).toEqual(["Cancelled."]);
  });

  it("leaves one preview, with all of the text, when a steered run is cancelled or fails", async () => {
    for (const reason of ["cancel", "failed"]) {
      const { output, shown } = answer("preview");
      const above = output(0);
      await show(above, text("Half"));
      (await above.abort("reanchor")).unwrap();
      const below = output(1);
      await show(below, text("Half an answer"));

      (await below.abort(reason)).unwrap();

      expect(shown()).toHaveLength(1);
      expect(shown()[0]).toStartWith("Half an answer");
    }
  });

  it("keeps a finished reply each time that the relay comes back to its cancel", async () => {
    const { output, restartIn, shown, recheckDelayMs } = answer("preview");
    const first = output();
    await show(first, text("Done."));
    (await first.finish()).unwrap();

    for (let look = 0; look < 3; look += 1) {
      restartIn("preview");
      (await output().abort("cancel")).unwrap();
      expect(shown()).toEqual(["Done."]);
      expect(recheckDelayMs()).toBeNull();
    }
  });

  describe("the button that an earlier start has left", () => {
    const inline = "inline" as const;
    const preview = "preview" as const;

    it.each([
      ...["cancel", "failed", "superseded"].flatMap((end) => [
        { end, left: preview, mode: inline, lane: 0 },
        { end, left: inline, mode: preview, lane: 0 },
        { end, left: preview, mode: preview, lane: 1 },
        { end, left: inline, mode: inline, lane: 1 },
      ]),
      { end: "finish", left: inline, mode: inline, lane: 1 },
    ])("goes at a $end in $mode mode and lane $lane, from $left mode", async (row) => {
      const { output, restartIn, messagesWithButton, recheckDelayMs } = answer(row.left);
      await show(output(0), text("Half"));
      expect(messagesWithButton()).toEqual(["m_1"]);

      restartIn(row.mode);
      const last = output(row.lane);
      if (row.end === "finish") {
        await show(last, text("Done."));
        (await last.finish()).unwrap();
      } else (await last.abort(row.end)).unwrap();

      expect(messagesWithButton()).toEqual([]);
      expect(recheckDelayMs()).toBeNull();
    });

    it("makes the relay come back when Discord does not take it", async () => {
      const { output, restartIn, failures, recheckDelayMs } = answer("preview");
      await show(output(0), text("Half"));

      restartIn("inline");
      failures.editFailure = Object.assign(new Error("unavailable"), { status: 503 });
      (await output(0).abort("superseded")).unwrap();

      expect(recheckDelayMs()).not.toBeNull();
    });

    it("goes when Discord refuses the files of a cancelled answer", async () => {
      const { output, restartIn, failures, messagesWithButton } = answer("inline");
      await show(output(0), text("Half"));

      restartIn("inline");
      const last = output(1);
      await show(last, text("an answer"), {
        type: "attachment.add",
        attachment: makeAttachment(1),
      });
      const refused = Object.assign(new Error("refused"), { status: 403, code: 50_013 });
      Object.assign(failures, { failEditWithFiles: true, failReplyAt: 1, replyFailure: refused });

      (await last.abort("cancel")).unwrap();
      expect(messagesWithButton()).toEqual([]);
    });
  });

  it("posts a file alone when the run has nothing to say", async () => {
    const { output, operations } = answer("preview");
    const out = output();
    await show(out, { type: "attachment.add", attachment: makeAttachment(1) }, text(""));

    (await out.finish()).unwrap();

    expect(operations.flatMap(({ options }) => uploadedFileNames(options))).toEqual([
      "image-1.png",
    ]);
    expect(operations.map(({ options }) => contentFromOptions(options)).join()).not.toContain(
      "empty_string",
    );
  });
});

describe("a creation that Discord does not answer for minutes", () => {
  afterEach(() => setSystemTime());

  it("protects a finished inline answer after repeated progress edits time out", async () => {
    const edited = Promise.withResolvers<void>();
    const repeated = Promise.withResolvers<void>();
    const pending = [edited, repeated];
    const started = answer("inline", {
      onEdit: () => {
        const attempt = pending.shift();
        if (!attempt) return;
        setSystemTime(Date.now() + 20_000);
        attempt.resolve();
      },
    });
    const out = started.output();
    await show(out, text("Half"), text("Half an"));
    await edited.promise;
    await show(out, text("Half an answer"));
    await repeated.promise;
    await show(out, text("Half an answer."));
    const result = (await out.finish()).unwrap();
    expect(result.last.messageId).not.toBe("m_1");
    expect(result.created).toEqual([result.last]);
    expect(started.deletedMessageIds).toEqual(["m_1"]);
    expect(started.shown()).toEqual(["Half an answer."]);
  });

  it("stops a retry whose wait outlasted the repair deadline", async () => {
    const started = answer("preview", { failSendAt: 1 });
    const deadline = Date.now() + 86_400_000;
    const clock = instantClock();
    const out = createTestOutput(started.client, {
      outputMode: "preview",
      opts: { mayStillWrite: () => Date.now() < deadline, withoutPreview: true },
      retryClock: {
        now: clock.now,
        sleep: async (duration) => {
          setSystemTime(deadline);
          await clock.sleep(duration);
        },
      },
    });
    await show(out, text("Done."));
    expect((await out.finish()).isErr()).toBe(true);
    expect(started.sendAttempts).toHaveLength(1);
    expect(started.shown()).toEqual([]);
  });

  it("makes the relay come back for a second message after it has deleted the first", async () => {
    const { output, shown, recheckDelayMs } = answer("preview", {
      onSend: (attempt) => {
        if (attempt === 1) setSystemTime(Date.now() + 20_000);
      },
    });
    const out = output();
    await show(out, text("Half"));
    (await out.finish()).unwrap();

    expect(shown()).toEqual(["Half"]);
    expect(recheckDelayMs()).toBeGreaterThan(60_000);
  });

  it.each(["inline", "preview"] as const)("leaves one message in %s mode", async (outputMode) => {
    const { output, shown, createdMessageIds } = answer(outputMode, {
      onLateRepeat: () => setSystemTime(Date.now() + 11 * 60_000),
    });
    const out = output();
    await show(out, text("Half"));
    expect(createdMessageIds).toHaveLength(2);

    await show(out, text("Done."));
    (await out.finish()).unwrap();

    expect(shown()).toEqual(["Done."]);
  });
});
