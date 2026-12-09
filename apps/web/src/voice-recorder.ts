import { Result } from "better-result";
import { PcmDownsampler, VOICE_MAX_SECONDS, encodeWav } from "./voice-wav";

export type MicrophoneFailure = { readonly message: string };

export type VoiceRecording = {
  /** Stops capture and returns the WAV recording. */
  stop(): File;
  /** Stops capture and discards the audio. */
  cancel(): void;
};

export type VoiceRecordingEvents = {
  onLevel: (level: number) => void;
  /** Capture ended without the user stopping it: the time limit, or the microphone went away. */
  onEnded: (reason: "limit" | "disconnected") => void;
};

// Batches render quanta into roughly 40 ms messages and downmixes to mono.
const CAPTURE_WORKLET = `
class LilacVoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(2048);
    this.size = 0;
  }
  process(inputs) {
    const channels = inputs[0];
    if (!channels || !channels.length) return true;
    const frames = channels[0].length;
    for (let frame = 0; frame < frames; frame++) {
      let sum = 0;
      for (const channel of channels) sum += channel[frame];
      this.buffer[this.size++] = sum / channels.length;
      if (this.size === this.buffer.length) {
        this.port.postMessage(this.buffer);
        this.buffer = new Float32Array(this.buffer.length);
        this.size = 0;
      }
    }
    return true;
  }
}
registerProcessor("lilac-voice-capture", LilacVoiceCapture);
`;

function microphoneFailure(name: string): MicrophoneFailure {
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return { message: "Microphone access is blocked. Allow it in your browser's site settings." };
    case "NotFoundError":
    case "OverconstrainedError":
      return { message: "No microphone found." };
    case "NotReadableError":
      return { message: "Another app is using the microphone." };
    default:
      return { message: "Couldn't start the microphone." };
  }
}

function recordingName(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `voice-${date}-${time}.wav`;
}

type Capture = {
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  node: AudioWorkletNode;
};

function domErrorName(cause: unknown): string {
  return cause instanceof DOMException ? cause.name : "";
}

function connectCapture(context: AudioContext, stream: MediaStream): Capture {
  const source = context.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(context, "lilac-voice-capture");
  source.connect(node);
  // Some engines only pull a worklet that reaches the destination. It outputs silence.
  node.connect(context.destination);
  return { context, source, node };
}

function closeFailedCapture(context: AudioContext, name: string) {
  void context.close();
  return Result.err(microphoneFailure(name));
}

async function openCapture(stream: MediaStream): Promise<Result<Capture, MicrophoneFailure>> {
  const created = Result.try({ try: () => new AudioContext(), catch: domErrorName });
  if (created.isErr()) return Result.err(microphoneFailure(created.error));
  const context = created.value;
  const module = URL.createObjectURL(
    new Blob([CAPTURE_WORKLET], { type: "application/javascript" }),
  );
  const loaded = await Result.tryPromise({
    try: () => context.audioWorklet.addModule(module),
    catch: domErrorName,
  });
  URL.revokeObjectURL(module);
  const capture = loaded.andThen(() =>
    Result.try({ try: () => connectCapture(context, stream), catch: domErrorName }),
  );
  if (capture.isErr()) return closeFailedCapture(context, capture.error);
  return capture;
}

/** Requests the microphone and records 16 kHz mono PCM until stopped. */
export async function startVoiceRecording(
  events: VoiceRecordingEvents,
): Promise<Result<VoiceRecording, MicrophoneFailure>> {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === "undefined")
    return Result.err({ message: "Voice input needs HTTPS and a current browser." });
  const opened = await Result.tryPromise({
    try: () =>
      navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      }),
    catch: domErrorName,
  });
  if (opened.isErr()) return Result.err(microphoneFailure(opened.error));
  const stream = opened.value;
  const capture = await openCapture(stream);
  if (capture.isErr()) {
    for (const track of stream.getTracks()) track.stop();
    return Result.err(capture.error);
  }
  const { context, source, node } = capture.value;
  const pcm = new PcmDownsampler(context.sampleRate);
  const limit = pcm.rate * VOICE_MAX_SECONDS;
  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    node.port.onmessage = null;
    source.disconnect();
    node.disconnect();
    for (const track of stream.getTracks()) {
      track.removeEventListener("ended", disconnected);
      track.stop();
    }
    void context.close();
  };
  function disconnected() {
    if (open) events.onEnded("disconnected");
  }
  node.port.onmessage = (event: MessageEvent<Float32Array>) => {
    if (!open || pcm.samples >= limit) return;
    events.onLevel(pcm.push(event.data));
    if (pcm.samples >= limit) events.onEnded("limit");
  };
  for (const track of stream.getAudioTracks()) track.addEventListener("ended", disconnected);
  return Result.ok({
    stop() {
      close();
      return new File([encodeWav(pcm.chunks, pcm.rate)], recordingName(), { type: "audio/wav" });
    },
    cancel: close,
  });
}
