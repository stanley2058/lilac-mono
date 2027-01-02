/** The runner's side of the protocol in apps/remote-runner/src/frame.rs. */
const MAGIC = "\0lilac-remote-session\n";
const HEADER_BYTES = 9;
/** What the runner sends of one stream until Core has used some of it. */
export const WINDOW_BYTES = 1024 * 1024;
export const CHUNK_BYTES = 64 * 1024;

const CLIENT_KINDS = {
  1: "request",
  2: "input",
  3: "inputEnd",
  4: "cancel",
  5: "ack",
  6: "ping",
  7: "terminate",
  8: "kill",
  9: "release",
} as const;

const SERVER_KINDS = {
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

export type ServerKind = keyof typeof SERVER_KINDS;
export type ClientKind = (typeof CLIENT_KINDS)[keyof typeof CLIENT_KINDS];
export type ClientMessage = {
  readonly kind: ClientKind;
  readonly id: number;
  readonly payload: Buffer;
};
export type Request = { readonly op: string; readonly [field: string]: unknown };

/** Core writes one whole frame at a time. */
export function decodeClientFrame(bytes: Uint8Array): ClientMessage {
  const frame = Buffer.from(bytes);
  const length = frame.readUInt32BE(0);
  const kind = CLIENT_KINDS[frame.readUInt8(4) as keyof typeof CLIENT_KINDS];
  if (!kind || frame.byteLength !== HEADER_BYTES + length) throw new Error("Not one client frame");
  return { kind, id: frame.readUInt32BE(5), payload: frame.subarray(HEADER_BYTES) };
}

export function encodeServerFrame(kind: ServerKind, id: number, payload: Uint8Array): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32BE(payload.byteLength, 0);
  header.writeUInt8(SERVER_KINDS[kind], 4);
  header.writeUInt32BE(id, 5);
  return Buffer.concat([header, payload]);
}

export function encodeHello(home: string, protocol = 1): Buffer {
  const hello = Buffer.from(JSON.stringify({ protocol, version: "0.1.0", home }));
  return Buffer.concat([Buffer.from(MAGIC), encodeServerFrame("hello", 0, hello)]);
}

/** The answer to a call: the length of its JSON, the JSON, and bytes that go with it. */
export function encodeReply(
  reply: { readonly value: unknown } | { readonly error: object },
  bytes: Uint8Array = new Uint8Array(),
): Buffer {
  const json = Buffer.from(JSON.stringify(reply));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.byteLength);
  return Buffer.concat([length, json, bytes]);
}

export function decodeAck(payload: Buffer): {
  readonly stream: "stdout" | "stderr";
  bytes: number;
} {
  return {
    stream: payload.readUInt8(0) === 0 ? "stdout" : "stderr",
    bytes: payload.readUInt32BE(1),
  };
}
