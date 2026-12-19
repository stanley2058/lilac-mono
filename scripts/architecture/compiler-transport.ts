import { closeSync, existsSync, readSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { dlopen, FFIType, ptr } from "bun:ffi";
import type { SyncTransport } from "tsrs/sync/transport";

const READ_BUFFER_BYTES = 1 << 20;
const MESSAGE_TUPLE = 0x93;
const UINT8 = 0xcc;
const BIN8 = 0xc4;
const BIN16 = 0xc5;
const BIN32 = 0xc6;
const REQUEST = 1;
const RESPONSE = 4;
const FAILURE = 5;

const LIBC_CANDIDATES =
  process.platform === "darwin"
    ? ["libSystem.B.dylib"]
    : ["libc.so.6", `libc.musl-${process.arch === "arm64" ? "aarch64" : "x86_64"}.so.1`];

function compilerExecutable(): string {
  const requireFromCompiler = createRequire(import.meta.resolve("tsrs/package.json"));
  const platform = `@tsrs/${process.platform}-${process.arch}`;
  for (const name of [platform, `${platform}-gnu`, `${platform}-musl`]) {
    try {
      const root = path.dirname(requireFromCompiler.resolve(`${name}/package.json`));
      const executable = path.join(root, process.platform === "win32" ? "tsrs.exe" : "tsrs");
      if (existsSync(executable)) return executable;
    } catch {
      // Only the package built for this platform is installed.
    }
  }
  throw new Error(`No tsrs executable is installed for ${platform}.`);
}

function loadPipe(): (descriptors: Int32Array) => number {
  for (const library of LIBC_CANDIDATES) {
    try {
      const { symbols } = dlopen(library, {
        pipe: { args: [FFIType.ptr], returns: FFIType.i32 },
      });
      return (descriptors) => symbols.pipe(ptr(descriptors));
    } catch {
      // Try the next C library name.
    }
  }
  throw new Error(`Cannot load pipe() from ${LIBC_CANDIDATES.join(" or ")}.`);
}

function openPipe(pipe: (descriptors: Int32Array) => number): readonly [number, number] {
  const descriptors = new Int32Array(2);
  if (pipe(descriptors) !== 0) throw new Error("Cannot create a pipe to the TypeScript server.");
  const [reader, writer] = descriptors;
  if (reader === undefined || writer === undefined) throw new Error("pipe() returned no handles.");
  return [reader, writer];
}

/**
 * Synchronous transport to a `tsrs --api` process.
 *
 * The packaged synchronous channel reads private Node stream handles that Bun does not provide, and
 * Bun's own "pipe" descriptors are non-blocking. Blocking pipes let the analyzer wait for a response
 * without yielding to the event loop.
 */
export class CompilerTransport implements SyncTransport {
  lastBytesSent = 0;
  lastBytesReceived = 0;
  readonly #reader: number;
  readonly #writer: number;
  readonly #child: Bun.Subprocess;
  readonly #encoder = new TextEncoder();
  readonly #buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
  #position = 0;
  #length = 0;
  #closed = false;

  constructor(cwd: string) {
    const pipe = loadPipe();
    const [childReader, writer] = openPipe(pipe);
    const [reader, childWriter] = openPipe(pipe);
    this.#reader = reader;
    this.#writer = writer;
    this.#child = Bun.spawn([compilerExecutable(), "--api", "--cwd", cwd], {
      stdio: [childReader, childWriter, "inherit"],
    });
    // The server stops when its input closes, so it must not keep this process alive.
    this.#child.unref();
    closeSync(childReader);
    closeSync(childWriter);
  }

  requestSync(method: string, payload: string): string {
    return this.#request(method, this.#encoder.encode(payload)).toString("utf8");
  }

  requestBinarySync(method: string, payload: Uint8Array): Uint8Array {
    return new Uint8Array(this.#request(method, payload));
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    closeSync(this.#writer);
    closeSync(this.#reader);
    this.#child.kill();
  }

  #request(method: string, payload: Uint8Array): Buffer {
    if (this.#closed) throw new Error(`TypeScript server is closed; cannot request ${method}.`);
    this.#send(method, payload);
    if (this.#readByte() !== MESSAGE_TUPLE) {
      throw new Error(`TypeScript server sent a malformed response to ${method}.`);
    }
    const kind = this.#readMessageKind();
    this.#readBinary();
    const response = this.#readBinary();
    this.lastBytesReceived = response.length;
    if (kind === FAILURE) {
      throw new Error(`TypeScript server rejected ${method}: ${response.toString("utf8")}`);
    }
    if (kind !== RESPONSE) {
      throw new Error(`TypeScript server sent message type ${kind} in response to ${method}.`);
    }
    return response;
  }

  #send(method: string, payload: Uint8Array): void {
    const name = this.#encoder.encode(method);
    const message = Buffer.allocUnsafe(9 + name.length + payload.length);
    message.set([MESSAGE_TUPLE, REQUEST, BIN8, name.length], 0);
    message.set(name, 4);
    message[4 + name.length] = BIN32;
    message.writeUInt32BE(payload.length, 5 + name.length);
    message.set(payload, 9 + name.length);
    let written = 0;
    while (written < message.length) {
      written += writeSync(this.#writer, message, written, message.length - written);
    }
    this.lastBytesSent = payload.length;
  }

  #readMessageKind(): number {
    const kind = this.#readByte();
    return kind === UINT8 ? this.#readByte() : kind;
  }

  #readBinary(): Buffer {
    const length = this.#readBinaryLength();
    const buffered = this.#length - this.#position;
    if (length <= buffered) {
      const start = this.#position;
      this.#position += length;
      return this.#buffer.subarray(start, this.#position);
    }
    const result = Buffer.allocUnsafe(length);
    this.#buffer.copy(result, 0, this.#position, this.#length);
    this.#position = this.#length;
    let filled = buffered;
    while (filled < length) filled += this.#readInto(result, filled);
    return result;
  }

  #readBinaryLength(): number {
    const marker = this.#readByte();
    if (marker === BIN8) return this.#readByte();
    if (marker === BIN16) return this.#readBigEndian(2);
    if (marker === BIN32) return this.#readBigEndian(4);
    throw new Error(`TypeScript server sent unexpected MessagePack marker ${marker}.`);
  }

  #readBigEndian(bytes: number): number {
    let value = 0;
    for (let index = 0; index < bytes; index += 1) value = value * 256 + this.#readByte();
    return value;
  }

  #readByte(): number {
    if (this.#position === this.#length) {
      this.#length = this.#readInto(this.#buffer, 0);
      this.#position = 0;
    }
    const byte = this.#buffer[this.#position];
    this.#position += 1;
    if (byte === undefined) throw new Error("TypeScript server response ended early.");
    return byte;
  }

  #readInto(target: Buffer, offset: number): number {
    const read = readSync(this.#reader, target, offset, target.length - offset, null);
    if (read === 0) throw new Error("TypeScript server closed the connection.");
    return read;
  }
}
