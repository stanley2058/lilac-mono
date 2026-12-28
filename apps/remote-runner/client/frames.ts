import { Result, TaggedError, type Result as ResultType } from "better-result";

/** The other end is `src/frame.rs`, which describes the format. */
export const PROTOCOL_VERSION = 1;
export const SESSION_MAGIC = new TextEncoder().encode("\0lilac-remote-session\n");
export const STREAM_WINDOW_BYTES = 1024 * 1024;

const HEADER_BYTES = 9;
const MAX_PREAMBLE_BYTES = 1024 * 1024;

export const ClientFrame = {
  request: 1,
  input: 2,
  inputEnd: 3,
  cancel: 4,
  ack: 5,
  ping: 6,
  terminate: 7,
  kill: 8,
  release: 9,
} as const;
export type ClientFrameKind = (typeof ClientFrame)[keyof typeof ClientFrame];

export const ServerFrame = {
  hello: 64,
  replyPart: 65,
  replyEnd: 66,
  started: 67,
  stdout: 68,
  stderr: 69,
  stdoutEnd: 70,
  stderrEnd: 71,
  exit: 72,
  pong: 73,
  inputAck: 74,
} as const;

export type Frame = { readonly kind: number; readonly id: number; readonly payload: Uint8Array };

export function encodeFrame(
  kind: ClientFrameKind,
  id: number,
  payload: Uint8Array = new Uint8Array(),
): Uint8Array {
  const frame = new Uint8Array(HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, payload.byteLength);
  view.setUint8(4, kind);
  view.setUint32(5, id);
  frame.set(payload, HEADER_BYTES);
  return frame;
}

/** JSON can carry half of a surrogate pair as an escape, which the runner does not accept. */
export function encodeJson(value: object): Uint8Array {
  const text = JSON.stringify(value).replace(
    /(?<!\\)((?:\\\\)*)\\ud[89a-f][0-9a-f]{2}/gu,
    "$1\\ufffd",
  );
  return new TextEncoder().encode(text);
}

export function readUint32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset);
}

export function joinBytes(parts: readonly Uint8Array[]): Uint8Array {
  const [only] = parts;
  return parts.length === 1 && only ? only : Buffer.concat(parts);
}

export class SessionStartMissing extends TaggedError("SessionStartMissing")<{
  readonly message: string;
}> {}

/** Splits the runner's stdout into frames and leaves out what a login shell printed first. */
export class FrameDecoder {
  #pending: Uint8Array = new Uint8Array();
  #started = false;
  #preamble = "";

  /** Text printed before the session started, for a failure message. */
  get preamble(): string {
    return this.#preamble;
  }

  push(chunk: Uint8Array): ResultType<Frame[], SessionStartMissing> {
    this.#pending = this.#pending.byteLength === 0 ? chunk : joinBytes([this.#pending, chunk]);
    if (!this.#started && !this.#skipPreamble()) {
      if (this.#pending.byteLength <= MAX_PREAMBLE_BYTES) return Result.ok([]);
      return Result.err(new SessionStartMissing({ message: "The runner did not start" }));
    }
    const frames: Frame[] = [];
    let offset = 0;
    while (this.#pending.byteLength - offset >= HEADER_BYTES) {
      const end = offset + HEADER_BYTES + readUint32(this.#pending, offset);
      if (end > this.#pending.byteLength) break;
      frames.push({
        kind: this.#pending[offset + 4] ?? 0,
        id: readUint32(this.#pending, offset + 5),
        payload: this.#pending.subarray(offset + HEADER_BYTES, end),
      });
      offset = end;
    }
    this.#pending = this.#pending.subarray(offset);
    return Result.ok(frames);
  }

  #skipPreamble(): boolean {
    const buffered = Buffer.from(
      this.#pending.buffer,
      this.#pending.byteOffset,
      this.#pending.byteLength,
    );
    const start = buffered.indexOf(SESSION_MAGIC);
    const end = start < 0 ? buffered.byteLength : start;
    this.#preamble = buffered.subarray(0, end).toString("utf8").slice(0, 2_000);
    if (start < 0) return false;
    this.#pending = this.#pending.subarray(start + SESSION_MAGIC.byteLength);
    this.#started = true;
    return true;
  }
}
