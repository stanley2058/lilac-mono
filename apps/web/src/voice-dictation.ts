import { Result } from "better-result";
import { createStore } from "zustand/vanilla";
import type { NativeClient } from "@stanley2058/lilac-client";
import type { VoiceFailureReason, VoiceStatus } from "@stanley2058/lilac-client-protocol";
import type { DictationMark } from "./components/composer-dictation";
import { transcribeVoice } from "./http";
import { startVoiceRecording } from "./voice-recorder";

export const VOICE_MODE_HINT_MS = 1600;
export const voiceModeLabels = {
  text: "Text only",
  both: "Text and audio",
  audio: "Audio only",
};
export type VoiceMode = keyof typeof voiceModeLabels;

export function voiceModeAvailable(mode: VoiceMode, transcription: boolean, canAttach: boolean) {
  if (mode === "audio") return canAttach;
  if (mode === "text") return transcription;
  return transcription && canAttach;
}

export type DictationPhase =
  | { phase: "idle" }
  | { phase: "starting" }
  | { phase: "recording"; startedAt: number; mode: VoiceMode; showMode?: boolean }
  | { phase: "waiting"; mode: "text" | "both" }
  | { phase: "transcribing" }
  | { phase: "cleaning" }
  | { phase: "error"; message: string; retryable: boolean; attachment?: boolean };

export type DictationState = DictationPhase & { status: VoiceStatus | undefined };

export type DictationHost = {
  /** Shows the placeholder at the cursor. Undefined while the editor is unavailable. */
  mark(label: string): DictationMark | undefined;
  cleanup(text: string, signal: AbortSignal): Promise<Result<string, string>>;
  /** Adds the recording to the draft. False when the draft has no room for it. */
  attach(file: File): boolean;
  canAttach(): boolean;
  notify(message: string): void;
  record?: typeof startVoiceRecording;
  transcribe?: typeof transcribeVoice;
};

// The recording is kept for these, so a retry needs no new recording.
const UNRETRYABLE = new Set<VoiceFailureReason>(["too-large", "no-speech"]);

const modeKey = "lilac-voice-mode-v1";
let unsavedMode: VoiceMode | undefined;

export function preferredVoiceMode(): VoiceMode {
  if (unsavedMode) return unsavedMode;
  return Result.try({
    try: (): VoiceMode => {
      const mode = localStorage.getItem(modeKey);
      if (mode === "text" || mode === "both" || mode === "audio") return mode;
      return localStorage.getItem("lilac-voice-keep-audio-v1") === "true" ? "both" : "text";
    },
    catch: () => "Storage unavailable",
  }).unwrapOr("text");
}

export function rememberVoiceMode(mode: VoiceMode) {
  const saved = Result.try({
    try: () => localStorage.setItem(modeKey, mode),
    catch: () => "Storage unavailable",
  });
  unsavedMode = saved.match({ ok: () => undefined, err: () => mode });
}

/** Runs transcript cleanup through Core. Any failure keeps the transcript as spoken. */
export async function cleanupTranscript(
  client: NativeClient | undefined,
  text: string,
  signal: AbortSignal,
): Promise<Result<string, string>> {
  const rpc = client?.rpc;
  if (!rpc) return Result.err("Lilac is offline");
  const cleaned = await Result.tryPromise({
    try: () => rpc.voice.cleanup({ text }, { signal }),
    catch: () => "Cleanup failed",
  });
  return cleaned.map((reply) => reply.text);
}

export type Dictation = ReturnType<typeof createDictation>;

/**
 * Records, transcribes and optionally cleans up one dictation at a time. A failed transcription
 * keeps its audio for retry until the user discards it or records again.
 */
export function createDictation(getHost: () => DictationHost) {
  const store = createStore<DictationState>(() => ({
    phase: "idle",
    status: undefined,
  }));
  const levels = new Set<(level: number) => void>();
  let session = 0;
  let recording: { stop(): File; cancel(): void } | undefined;
  let mark: DictationMark | undefined;
  let audio: File | undefined;
  let abort: AbortController | undefined;
  let skip: AbortController | undefined;
  let hint: ReturnType<typeof setTimeout> | undefined;

  const setPhase = (phase: DictationPhase) =>
    store.setState({ ...phase, status: store.getState().status }, true);

  function reset() {
    session++;
    clearTimeout(hint);
    recording?.cancel();
    recording = undefined;
    abort?.abort();
    abort = undefined;
    skip = undefined;
    mark?.remove();
    mark = undefined;
    audio = undefined;
    setPhase({ phase: "idle" });
  }

  function fail(message: string, retryable: boolean) {
    abort = undefined;
    skip = undefined;
    mark?.update("Transcription failed", "error");
    setPhase({ phase: "error", message, retryable });
  }

  function failStart(message: string) {
    mark?.remove();
    mark = undefined;
    setPhase({ phase: "error", message, retryable: false });
  }

  async function start(preference: VoiceMode = "text") {
    const { phase } = store.getState();
    if (phase !== "idle" && phase !== "error") return;
    reset();
    const token = session;
    setPhase({ phase: "starting" });
    const host = getHost();
    // Marking before the permission prompt keeps the transcript where the user started dictating.
    mark = host.mark("Starting microphone…");
    const result = await (host.record ?? startVoiceRecording)({
      onLevel(level) {
        for (const listener of levels) listener(level);
      },
      onEnded(reason) {
        if (token !== session) return;
        host.notify(
          reason === "limit"
            ? "Recording stopped at the 10-minute limit."
            : "The microphone disconnected.",
        );
        stop();
      },
    });
    if (result.isErr()) {
      if (token === session) failStart(result.error.message);
      return;
    }
    if (token !== session) {
      result.value.cancel();
      return;
    }
    recording = result.value;
    // The editor may have mounted while the microphone was starting.
    if (mark) mark.update("Listening…", "pending");
    else mark = getHost().mark("Listening…");
    let mode = preference;
    if (store.getState().status?.transcription === false) mode = "audio";
    else if (preference === "both" && !getHost().canAttach()) mode = "text";
    setPhase({ phase: "recording", startedAt: Date.now(), mode });
  }

  function selectMode(mode: VoiceMode) {
    const state = store.getState();
    if (state.phase !== "recording") return;
    if (!voiceModeAvailable(mode, !!state.status?.transcription, getHost().canAttach())) return;
    store.setState({ mode, showMode: true });
    clearTimeout(hint);
    mark?.update(voiceModeLabels[mode], "pending");
    hint = setTimeout(() => {
      store.setState({ showMode: false });
      mark?.update("Listening…", "pending");
    }, VOICE_MODE_HINT_MS);
  }

  function attachOnly(file: File) {
    const host = getHost();
    if (host.canAttach() && host.attach(file)) return reset();
    mark?.update("Recording not attached", "error");
    setPhase({
      phase: "error",
      message: "Couldn't attach recording",
      retryable: true,
      attachment: true,
    });
  }

  function stop() {
    const state = store.getState();
    if (state.phase !== "recording" || !recording) return;
    clearTimeout(hint);
    audio = recording.stop();
    recording = undefined;
    if (state.mode === "audio") return attachOnly(audio);
    if (!state.status) return waitForStatus(state.mode);
    finishTextRecording(state.mode, audio);
  }

  function waitForStatus(mode: "text" | "both") {
    mark?.update("Waiting for voice settings…", "pending");
    setPhase({ phase: "waiting", mode });
  }

  function finishTextRecording(mode: "text" | "both", file: File) {
    const host = getHost();
    if (mode === "both" && (!host.canAttach() || !host.attach(file)))
      host.notify("The recording couldn't be attached, so only the transcript will be added.");
    void transcribe();
  }

  async function transcribe() {
    const file = audio;
    if (!file) return;
    if (!store.getState().status?.transcription) return fail("Transcription unavailable", true);
    const token = session;
    const controller = new AbortController();
    abort = controller;
    setPhase({ phase: "transcribing" });
    mark?.update("Transcribing…", "pending");
    const host = getHost();
    const reply = await (host.transcribe ?? transcribeVoice)(file, controller.signal);
    if (token !== session) return;
    if (reply.isErr()) {
      if (reply.error.code === "canceled") return;
      fail(reply.error.message, true);
      return;
    }
    const value = reply.value;
    if (value.kind === "text") {
      await finish(value.text, token, controller.signal);
      return;
    }
    if (value.reason !== "no-speech") {
      fail(value.message, !UNRETRYABLE.has(value.reason));
      return;
    }
    host.notify(value.message);
    reset();
  }

  /** Returns the cleaned transcript, the original when cleanup fails or is skipped, or undefined when superseded. */
  async function cleanTranscript(transcript: string, token: number, signal: AbortSignal) {
    const skipping = new AbortController();
    skip = skipping;
    setPhase({ phase: "cleaning" });
    mark?.update("Cleaning up…", "pending");
    const cleaned = await getHost().cleanup(transcript, AbortSignal.any([signal, skipping.signal]));
    if (token !== session) return undefined;
    return cleaned.match({
      ok: (value) => value,
      err: () => {
        if (!skipping.signal.aborted)
          getHost().notify("Couldn't clean up the transcript, so it was inserted as spoken.");
        return transcript;
      },
    });
  }

  async function finish(transcript: string, token: number, signal: AbortSignal) {
    const text = store.getState().status?.cleanup
      ? await cleanTranscript(transcript, token, signal)
      : transcript;
    if (text === undefined) return;
    const target = mark ?? getHost().mark("");
    mark = undefined;
    target?.insert(text);
    reset();
  }

  return {
    store,
    start,
    selectMode,
    stop,
    useAudio() {
      if (store.getState().phase === "waiting" && audio) attachOnly(audio);
    },
    /** Stops recording or transcription and discards the audio. */
    cancel: reset,
    retry() {
      const state = store.getState();
      if (state.phase !== "error" || !state.retryable || !audio) return;
      if (state.attachment) return attachOnly(audio);
      void transcribe();
    },
    skipCleanup() {
      skip?.abort();
    },
    configure(status: VoiceStatus) {
      const state = store.getState();
      const current = state.status;
      if (current?.transcription === status.transcription && current.cleanup === status.cleanup)
        return;
      // Only the initial status can select a fallback. A refresh must not change the user's choice.
      if (!current && !status.transcription && state.phase === "recording")
        return store.setState({ status, mode: "audio" });
      store.setState({ status });
      if (state.phase !== "waiting" || !audio) return;
      if (!status.transcription) return attachOnly(audio);
      finishTextRecording(state.mode, audio);
    },
    subscribeLevel(listener: (level: number) => void) {
      levels.add(listener);
      return () => {
        levels.delete(listener);
      };
    },
    dispose: reset,
  };
}
