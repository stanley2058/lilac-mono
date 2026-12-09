import { describe, expect, it } from "bun:test";
import { Result } from "better-result";
import type { VoiceTranscriptionReply } from "@stanley2058/lilac-client-protocol";
import type { DictationMark } from "../src/components/composer-dictation";
import { WebRequestFailed } from "../src/http";
import { createDictation, type DictationHost } from "../src/voice-dictation";
import type { VoiceRecordingEvents } from "../src/voice-recorder";

type Reply = Result<VoiceTranscriptionReply, WebRequestFailed>;

function harness(
  options: {
    cleanup?: boolean;
    keepAudio?: boolean;
    draftFull?: boolean;
    micDenied?: boolean;
    editorLate?: boolean;
  } = {},
) {
  const log: string[] = [];
  const replies: Array<PromiseWithResolvers<Reply>> = [];
  const cleanups: Array<PromiseWithResolvers<Result<string, string>>> = [];
  const attached: File[] = [];
  let events: VoiceRecordingEvents | undefined;
  let canceled = 0;
  let marks = 0;
  const mark = (label: string): DictationMark | undefined => {
    // An editor that mounts late has no position for the first mark.
    if (options.editorLate && marks++ === 0) return undefined;
    log.push(`mark ${label}`);
    return {
      update: (next, state) => log.push(`update ${next} ${state}`),
      insert: (text) => log.push(`insert ${text}`),
      remove: () => log.push("remove"),
    };
  };
  const host: DictationHost = {
    mark,
    cleanup(text, signal) {
      log.push(`cleanup ${text}`);
      const pending = Promise.withResolvers<Result<string, string>>();
      signal.addEventListener("abort", () => pending.resolve(Result.err("aborted")));
      cleanups.push(pending);
      return pending.promise;
    },
    attach: (file) => {
      if (options.draftFull) return false;
      attached.push(file);
      return true;
    },
    keepAudio: () => !!options.keepAudio,
    notify: (message) => log.push(`notify ${message}`),
    async record(next) {
      if (options.micDenied) return Result.err({ message: "Microphone access is blocked." });
      events = next;
      return Result.ok({
        stop: () => new File([new Uint8Array(4)], "voice.wav", { type: "audio/wav" }),
        cancel: () => {
          canceled++;
        },
      });
    },
    transcribe() {
      const pending = Promise.withResolvers<Reply>();
      replies.push(pending);
      return pending.promise;
    },
  };
  const dictation = createDictation(() => host);
  dictation.configure({ transcription: true, cleanup: !!options.cleanup });
  return {
    dictation,
    log,
    replies,
    cleanups,
    attached,
    events: () => events,
    canceled: () => canceled,
    phase: () => dictation.store.getState().phase,
  };
}

const flush = () => Promise.resolve().then(() => Promise.resolve());

describe("createDictation", () => {
  it("records, transcribes, and inserts at the placeholder", async () => {
    const test = harness();
    await test.dictation.start();
    expect(test.phase()).toBe("recording");
    test.dictation.stop();
    expect(test.phase()).toBe("transcribing");
    test.replies[0]!.resolve(Result.ok({ kind: "text", text: "hello there" }));
    await flush();
    expect(test.phase()).toBe("idle");
    expect(test.log).toEqual([
      "mark Starting microphone…",
      "update Listening… pending",
      "update Transcribing… pending",
      "insert hello there",
    ]);
  });

  it("marks the insertion point before the microphone is ready and removes it on failure", async () => {
    const test = harness({ micDenied: true });
    const starting = test.dictation.start();
    expect(test.log).toEqual(["mark Starting microphone…"]);
    await starting;
    expect(test.log).toEqual(["mark Starting microphone…", "remove"]);
    expect(test.dictation.store.getState()).toMatchObject({
      phase: "error",
      message: "Microphone access is blocked.",
      retryable: false,
    });
  });

  it("marks the cursor once recording starts when the editor mounts during setup", async () => {
    const test = harness({ editorLate: true });
    await test.dictation.start();
    expect(test.phase()).toBe("recording");
    expect(test.log).toEqual(["mark Listening…"]);
  });

  it("keeps the audio after a failure and retries without recording again", async () => {
    const test = harness();
    await test.dictation.start();
    test.dictation.stop();
    test.replies[0]!.resolve(
      Result.ok({ kind: "failed", reason: "rate-limited", message: "Slow down" }),
    );
    await flush();
    expect(test.dictation.store.getState()).toMatchObject({
      phase: "error",
      message: "Slow down",
      retryable: true,
    });
    expect(test.log.at(-1)).toBe("update Transcription failed error");

    test.dictation.retry();
    expect(test.replies).toHaveLength(2);
    test.replies[1]!.resolve(Result.ok({ kind: "text", text: "second try" }));
    await flush();
    expect(test.log.at(-1)).toBe("insert second try");
    expect(test.phase()).toBe("idle");
  });

  it("removes the placeholder when no speech was detected", async () => {
    const test = harness();
    await test.dictation.start();
    test.dictation.stop();
    test.replies[0]!.resolve(
      Result.ok({ kind: "failed", reason: "no-speech", message: "No speech detected." }),
    );
    await flush();
    expect(test.phase()).toBe("idle");
    expect(test.log.slice(-2)).toEqual(["notify No speech detected.", "remove"]);
  });

  it("treats network failures as retryable and ignores canceled requests", async () => {
    const test = harness();
    await test.dictation.start();
    test.dictation.stop();
    test.replies[0]!.resolve(
      Result.err(new WebRequestFailed({ code: "unavailable", message: "Could not connect" })),
    );
    await flush();
    expect(test.dictation.store.getState()).toMatchObject({ phase: "error", retryable: true });
  });

  it("cleans up the transcript and falls back to the raw text when skipped", async () => {
    const test = harness({ cleanup: true });
    await test.dictation.start();
    test.dictation.stop();
    test.replies[0]!.resolve(Result.ok({ kind: "text", text: "um hello" }));
    await flush();
    expect(test.phase()).toBe("cleaning");
    test.dictation.skipCleanup();
    await flush();
    expect(test.log.slice(-3)).toEqual([
      "update Cleaning up… pending",
      "cleanup um hello",
      "insert um hello",
    ]);
    expect(test.log.some((entry) => entry.startsWith("notify"))).toBe(false);
  });

  it("inserts cleaned text, or the raw text with a notice when cleanup fails", async () => {
    const test = harness({ cleanup: true });
    await test.dictation.start();
    test.dictation.stop();
    test.replies[0]!.resolve(Result.ok({ kind: "text", text: "um hello" }));
    await flush();
    test.cleanups[0]!.resolve(Result.ok("Hello."));
    await flush();
    expect(test.log.at(-1)).toBe("insert Hello.");

    await test.dictation.start();
    test.dictation.stop();
    test.replies[1]!.resolve(Result.ok({ kind: "text", text: "um again" }));
    await flush();
    test.cleanups[1]!.resolve(Result.err("failed"));
    await flush();
    expect(test.log.slice(-2)).toEqual([
      "notify Couldn't clean up the transcript, so it was inserted as spoken.",
      "insert um again",
    ]);
  });

  it("attaches the recording when keep audio is on", async () => {
    const test = harness({ keepAudio: true });
    await test.dictation.start();
    test.dictation.stop();
    expect(test.attached.map((file) => file.name)).toEqual(["voice.wav"]);
  });

  it("says so when a full draft has no room for the recording", async () => {
    const test = harness({ keepAudio: true, draftFull: true });
    await test.dictation.start();
    test.dictation.stop();
    expect(test.log).toContain(
      "notify The recording couldn't be attached, so only the transcript will be added.",
    );
    expect(test.phase()).toBe("transcribing");
  });

  it("stops at the time limit and transcribes what was recorded", async () => {
    const test = harness();
    await test.dictation.start();
    test.events()!.onEnded("limit");
    expect(test.phase()).toBe("transcribing");
    expect(test.log).toContain("notify Recording stopped at the 10-minute limit.");
  });

  it("cancels recording and in-flight transcription without inserting", async () => {
    const test = harness();
    await test.dictation.start();
    test.dictation.cancel();
    expect(test.canceled()).toBe(1);
    expect(test.phase()).toBe("idle");

    await test.dictation.start();
    test.dictation.stop();
    test.dictation.cancel();
    test.replies[0]!.resolve(Result.ok({ kind: "text", text: "late" }));
    await flush();
    expect(test.log).not.toContain("insert late");
    expect(test.phase()).toBe("idle");
  });
});
