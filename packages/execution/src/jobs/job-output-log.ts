import type { FileHandle } from "node:fs/promises";

import { createLogger } from "@stanley2058/lilac-utils";
import { Result } from "better-result";

import { captureRuntimeError } from "@stanley2058/lilac-utils/runtime-error-format";

const logger = createLogger({ module: "background-jobs" });

function isInsideCharacter(bytes: Uint8Array, index: number): boolean {
  return ((bytes[index] ?? 0) & 0xc0) === 0x80;
}

/** How far a UTF-8 character can reach past the page in which it starts. */
export const MAX_CHARACTER_REST_BYTES = 3;

/**
 * The characters that start in the first `pageBytes` bytes. `bytes` goes on for the rest of the last
 * one. A page leaves out the rest of the character before it, so pages join without a gap.
 */
export function decodeOutputPage(bytes: Buffer, pageBytes: number): string {
  const nextCharacter = (from: number) => {
    let index = from;
    while (index < from + MAX_CHARACTER_REST_BYTES && isInsideCharacter(bytes, index)) index++;
    return index;
  };
  return bytes.toString("utf8", nextCharacter(0), nextCharacter(pageBytes));
}

type JobOutputSource = "stdout" | "stderr";

type HeldChunk = { readonly order: number; readonly bytes: Uint8Array };

/** The last output of one stream. */
class JobOutputEnd {
  readonly #maxBytes: number;
  readonly #chunks: HeldChunk[] = [];
  #bytes = 0;
  #omittedBytes = 0;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  get omittedBytes(): number {
    return this.#omittedBytes;
  }

  hold(chunk: HeldChunk): void {
    this.#chunks.push(chunk);
    this.#bytes += chunk.bytes.byteLength;
    while (this.#bytes - this.#chunks[0]!.bytes.byteLength >= this.#maxBytes) {
      this.#omit(this.#chunks.shift()!.bytes.byteLength);
    }
  }

  take(): readonly HeldChunk[] {
    const [first, ...rest] = this.#chunks;
    if (!first || this.#bytes <= this.#maxBytes) return this.#chunks;
    let start = this.#bytes - this.#maxBytes;
    while (isInsideCharacter(first.bytes, start)) start++;
    this.#omit(start);
    return [{ order: first.order, bytes: first.bytes.subarray(start) }, ...rest];
  }

  #omit(bytes: number): void {
    this.#bytes -= bytes;
    this.#omittedBytes += bytes;
  }
}

/**
 * The log of one job. Past `maxBytes` it holds the last output of each stream in memory and writes
 * it at the end, because the reason why a command failed is usually there. The streams have separate
 * room, because an error can be read before a lot of output that the command wrote earlier.
 */
export class JobOutputLog {
  readonly #handle: FileHandle;
  readonly #maxBytes: number;
  readonly #ends: Readonly<Record<JobOutputSource, JobOutputEnd>>;
  #heldChunks = 0;
  #bytes = 0;
  #unwrittenBytes = 0;
  #isFull = false;
  #isClosed = false;
  #isIncomplete = false;

  constructor(options: {
    readonly handle: FileHandle;
    readonly maxBytes: number;
    readonly maxEndBytes: number;
  }) {
    this.#handle = options.handle;
    this.#maxBytes = options.maxBytes;
    this.#ends = {
      stdout: new JobOutputEnd(options.maxEndBytes),
      stderr: new JobOutputEnd(options.maxEndBytes),
    };
  }

  get bytes(): number {
    return this.#bytes;
  }

  get hasUnwrittenOutput(): boolean {
    return this.#unwrittenBytes > 0;
  }

  get isTruncated(): boolean {
    return this.#isIncomplete || this.#omittedBytes > 0;
  }

  get #omittedBytes(): number {
    return this.#unwrittenBytes + this.#ends.stdout.omittedBytes + this.#ends.stderr.omittedBytes;
  }

  /** Never fails, because a reader that stops leaves the job with a full pipe. */
  async append(source: JobOutputSource, text: string): Promise<void> {
    if (this.#isClosed || text.length === 0) return;
    const bytes = Buffer.from(text, "utf8");
    if (this.#isFull) return this.#holdEnd(source, bytes);
    const remaining = this.#maxBytes - this.#bytes;
    if (bytes.byteLength <= remaining) return this.#write(bytes);

    this.#isFull = true;
    let cut = remaining;
    while (cut > 0 && isInsideCharacter(bytes, cut)) cut--;
    this.#holdEnd(source, bytes.subarray(cut));
    await this.#write(bytes.subarray(0, cut));
  }

  /** The command can have printed more than the log received. */
  markIncomplete(): void {
    this.#isIncomplete = true;
  }

  async close(): Promise<void> {
    this.#isClosed = true;
    const held = [...this.#ends.stdout.take(), ...this.#ends.stderr.take()].sort(
      (left, right) => left.order - right.order,
    );
    if (this.#omittedBytes > 0) {
      await this.#write(Buffer.from(`\n[${this.#omittedBytes} bytes of output omitted]\n`));
    }
    await this.#write(Buffer.concat(held.map((chunk) => chunk.bytes)));
    if (this.#isIncomplete) {
      await this.#write(Buffer.from("\n[Output capture ended early, so output may be missing]\n"));
    }
    await Result.tryPromise({ try: () => this.#handle.close(), catch: captureRuntimeError });
  }

  #holdEnd(source: JobOutputSource, bytes: Uint8Array): void {
    this.#ends[source].hold({ order: this.#heldChunks++, bytes });
  }

  async #write(bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength === 0) return;
    this.#bytes += bytes.byteLength;
    const written = await Result.tryPromise({
      try: () => this.#handle.appendFile(bytes),
      catch: captureRuntimeError,
    });
    written.match({
      ok: () => undefined,
      err: () => this.#noteUnwritten(bytes.byteLength),
    });
  }

  #noteUnwritten(bytes: number): void {
    logger.warn("job output could not be written");
    this.#isFull = true;
    this.#bytes -= bytes;
    this.#unwrittenBytes += bytes;
  }
}

type HeldText = { readonly source: JobOutputSource; readonly text: string };

/**
 * The output of a command that can still become a job. It stays in memory while it is short, so an
 * ordinary command writes no file.
 */
export class PendingJobOutput {
  readonly #openLog: () => Promise<JobOutputLog | null>;
  readonly #maxHeldBytes: number;
  #held: HeldText[] = [];
  #heldBytes = 0;
  #log: JobOutputLog | null = null;
  #hasFailed = false;
  /** Both streams append at once, and the log has to keep their order. */
  #queue: Promise<void> = Promise.resolve();

  constructor(options: {
    readonly openLog: () => Promise<JobOutputLog | null>;
    readonly maxHeldBytes: number;
  }) {
    this.#openLog = options.openLog;
    this.#maxHeldBytes = options.maxHeldBytes;
  }

  append(source: JobOutputSource, text: string): Promise<void> {
    if (text.length === 0) return Promise.resolve();
    return this.#enqueue(async () => {
      if (this.#hasFailed) return;
      if (this.#log) return this.#log.append(source, text);
      this.#held.push({ source, text });
      this.#heldBytes += Buffer.byteLength(text, "utf8");
      if (this.#heldBytes > this.#maxHeldBytes) await this.#moveToLog();
    });
  }

  /** Null when the output could not be kept. */
  async openLog(): Promise<JobOutputLog | null> {
    await this.#enqueue(() => this.#moveToLog());
    return this.#log;
  }

  async #moveToLog(): Promise<void> {
    if (this.#log || this.#hasFailed) return;
    const log = await this.#openLog();
    const held = this.#held;
    this.#held = [];
    this.#heldBytes = 0;
    this.#hasFailed = log === null;
    if (!log) return;
    for (const { source, text } of held) await log.append(source, text);
    this.#log = log;
  }

  #enqueue(run: () => Promise<void>): Promise<void> {
    this.#queue = this.#queue.then(run);
    return this.#queue;
  }
}
