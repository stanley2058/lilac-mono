import {
  BlobAdapterFailure,
  BlobCloseFailed,
  BlobDeleteFailed,
  BlobMaintenanceFailed,
  BlobReadSourceFailure,
  BlobStoreClosed,
  BlobUploadFailed,
  BlobUploadReservationFailed,
  createLocalBlobStore,
  type BlobRead,
  type BlobSource,
  type BlobStore,
  type BlobUpload,
  type BlobUploadStartError,
} from "@stanley2058/lilac-blob-storage";
import { Result, type Result as ResultType } from "better-result";
import { MemoryBlobBackend } from "../../../../../packages/blob-storage/src/memory-backend";
import { SupervisedBlobStore } from "../../../../../packages/blob-storage/src/store";
import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";

/** `lost` has its effect and reports a failure. `silent` has its effect and never answers. */
const FATES: Domain = ["ok", "slow/40", "slow/700", "slow/40000", "refused", "lost", "silent"];
/** What becomes of the bytes. `broken` ends them in the middle. */
const TRANSFERS: Domain = ["ok", "slow/700", "slow/40000", "broken"];
const MESSAGE = "The simulated blob storage failed";

function unavailable(operation: string): BlobAdapterFailure {
  return new BlobAdapterFailure({ kind: "unavailable", operation, message: MESSAGE });
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** How long somebody watches a Core that waits for a storage that never answers, before they restart it. */
export const HANG_MS = 2 * 60_000;

/** Production's storage in memory, which also shows whose bytes it still has. */
class VisibleBlobBackend extends MemoryBlobBackend {
  /** Contents and unfinished uploads, by their key. */
  readonly kept = new Map<string, Uint8Array>();

  override async openSink(objectId: string, generation: string) {
    const opened = await super.openSink(objectId, generation);
    const chunks: Uint8Array[] = [];
    return opened.map((sink) => ({
      write: (chunk: Uint8Array) => {
        chunks.push(chunk.slice());
        return sink.write(chunk);
      },
      finish: () => {
        this.kept.set(`temporary/${objectId}.${generation}`, Buffer.concat(chunks));
        return sink.finish();
      },
      abort: () => {
        this.kept.delete(`temporary/${objectId}.${generation}`);
        return sink.abort();
      },
    }));
  }

  override commitTemp(...input: Parameters<MemoryBlobBackend["commitTemp"]>) {
    const [objectId, generation, contentKey] = input;
    const temporary = `temporary/${objectId}.${generation}`;
    const bytes = this.kept.get(temporary);
    if (bytes) this.kept.set(contentKey, bytes);
    this.kept.delete(temporary);
    return super.commitTemp(...input);
  }

  override deleteKeys(keys: readonly string[]) {
    for (const key of keys) this.kept.delete(key);
    return super.deleteKeys(keys);
  }
}

type Upload = { readonly completion: BlobUpload["completion"]; settled: boolean };

/**
 * The blob storage of a deployment, which outlives Core. Each life opens it anew. The store itself is production's,
 * over files or in memory.
 */
export class SimulatedBlobs {
  /** How many operations have failed, for work that fails with one of them. */
  failures = 0;
  /** Deadlines already past when a staged upload reaches validation, by the hash of its bytes. */
  readonly expiredStarts = new Map<string, number[]>();
  /** When the last one did. */
  failedAt = Number.NEGATIVE_INFINITY;
  /** Told of each life that begins to wait for an answer that never comes. */
  onHang = (_generation: Generation): void => {};
  /** The bytes that the storage has at this moment. Only one in memory shows them. */
  kept: ReadonlyMap<string, Uint8Array> = new Map();

  private constructor(
    private readonly simulation: Simulation,
    private readonly connect: () => Promise<BlobStore>,
  ) {}

  /** Each life has a store of its own over the same files, so a crash leaves an upload as it was. */
  static inFiles(simulation: Simulation, directory: string): SimulatedBlobs {
    return new SimulatedBlobs(simulation, async () => {
      const created = await createLocalBlobStore({ root: directory });
      if (created.isErr()) throw created.error;
      return created.value;
    });
  }

  /** The same with the contents in memory. */
  static inMemory(simulation: Simulation): SimulatedBlobs {
    const backend = new VisibleBlobBackend();
    const blobs = new SimulatedBlobs(simulation, () =>
      Promise.resolve(new SupervisedBlobStore(backend)),
    );
    blobs.kept = backend.kept;
    return blobs;
  }

  /** Whether the storage can never give the object again. Only one in memory can tell. */
  isLost(objectId: string): boolean {
    return ![...this.kept.keys()].some(
      (key) => key.includes(objectId) && !key.startsWith("temporary/"),
    );
  }

  async open(generation: Generation): Promise<BlobStore> {
    const failed = (fate: string): void => {
      this.failures += 1;
      this.failedAt = this.simulation.now;
      if (fate === "silent") this.onHang(generation);
    };
    const store = await this.connect();
    return new FaultyBlobStore(this.simulation, generation, store, failed, this.expiredStarts);
  }
}

class FaultyBlobStore implements BlobStore {
  readonly #uploads = new Set<Upload>();
  readonly #sources = new Set<(reason: Error) => void>();
  #closed = false;

  constructor(
    private readonly simulation: Simulation,
    private readonly generation: Generation,
    private readonly store: BlobStore,
    private readonly failed: (fate: string) => void,
    private readonly expiredStarts: Map<string, number[]>,
  ) {}

  startStagedUpload(input: Parameters<BlobStore["startStagedUpload"]>[0]) {
    return this.#upload("startStagedUpload", input.source, (source) => {
      const { stagingExpiresAt, expectedSha256 } = input;
      if (expectedSha256 && stagingExpiresAt <= this.generation.wallNow()) {
        const expired = this.expiredStarts.get(expectedSha256) ?? [];
        expired.push(stagingExpiresAt);
        this.expiredStarts.set(expectedSha256, expired);
      }
      return this.store.startStagedUpload({ ...input, source });
    });
  }

  startUpload(input: Parameters<BlobStore["startUpload"]>[0]) {
    return this.#upload("startUpload", input.source, (source) =>
      this.store.startUpload({ ...input, source }),
    );
  }

  adopt(...args: Parameters<BlobStore["adopt"]>) {
    return this.#call("adopt", () => this.store.adopt(...args), unavailable);
  }

  resolve(...args: Parameters<BlobStore["resolve"]>) {
    return this.#call("resolve", () => this.store.resolve(...args), unavailable);
  }

  async open(ref: Parameters<BlobStore["open"]>[0]) {
    const opened = await this.#call("open", () => this.store.open(ref), unavailable);
    return opened.map((read) => this.#follow(read));
  }

  delete(target: Parameters<BlobStore["delete"]>[0]) {
    return this.#call(
      "delete",
      () => this.store.delete(target),
      (operation) => new BlobDeleteFailed({ failure: unavailable(operation), message: MESSAGE }),
    );
  }

  maintain(input?: Parameters<BlobStore["maintain"]>[0]) {
    return this.#call(
      "maintain",
      () => this.store.maintain(input),
      () => new BlobMaintenanceFailed({ message: MESSAGE }),
    );
  }

  close(input: Parameters<BlobStore["close"]>[0]) {
    this.#closed = true;
    const interrupted = [...this.#uploads].filter(({ settled }) => !settled).length;
    return this.#call(
      "close",
      async () => {
        const closed = await this.store.close(input);
        this.#breakOff();
        return closed.map(({ interruptedUploads }) => ({
          interruptedUploads: Math.max(interrupted, interruptedUploads),
        }));
      },
      () => new BlobCloseFailed({ message: MESSAGE }),
    );
  }

  #breakOff(): void {
    for (const end of this.#sources) end(new Error("The upload was interrupted"));
    this.#sources.clear();
  }

  async #upload(
    operation: string,
    source: BlobSource,
    start: (source: BlobSource) => Promise<ResultType<BlobUpload, BlobUploadStartError>>,
  ): Promise<ResultType<BlobUpload, BlobUploadStartError>> {
    if (this.#closed) return Result.err(new BlobStoreClosed({ message: "Blob store is closed" }));
    const transfer = this.#decide(`${operation} transfer`, TRANSFERS);
    const started = await this.#call(
      operation,
      () => start(this.#transferred(source, transfer)),
      () => new BlobUploadReservationFailed({ message: MESSAGE }),
      // Production leaves the source alone until it has heard of its reservation.
      () => start(new Uint8Array()),
    );
    return started.map(({ handle, completion }) => {
      const upload: Upload = {
        completion: this.#call(
          `${operation} completion`,
          () => completion,
          () => new BlobUploadFailed({ reason: "write", message: MESSAGE }),
        ),
        settled: false,
      };
      this.#uploads.add(upload);
      void completion.then(
        () => (upload.settled = true),
        () => (upload.settled = true),
      );
      return { handle, completion: upload.completion };
    });
  }

  #follow(read: BlobRead): BlobRead {
    const transfer = this.#decide("open transfer", TRANSFERS);
    if (transfer === "ok") return read;
    if (transfer !== "broken") {
      return { ...read, stream: this.#transferred(read.stream, transfer) as BlobRead["stream"] };
    }
    const ended = Promise.withResolvers<Awaited<BlobRead["completion"]>>();
    const stream = this.#transferred(read.stream, transfer, () =>
      ended.resolve(Result.err(new BlobReadSourceFailure({ message: MESSAGE }))),
    ) as BlobRead["stream"];
    // Production settles a read that its reader cancels.
    void read.completion.then((result) => result.isErr() && ended.resolve(result));
    return { ref: read.ref, stream, completion: ended.promise };
  }

  /** The same bytes, which take a while or end in the middle. A stream also ends with the life that reads it. */
  #transferred(source: BlobSource, transfer: string, broken = (): void => {}): BlobSource {
    if (transfer === "ok" && source instanceof Uint8Array) return source;
    const reader = (source instanceof Uint8Array ? streamOf(source) : source).getReader();
    const delay = transfer.startsWith("slow/") ? Number(transfer.slice("slow/".length)) : 0;
    let first = true;
    let stop = (_reason: Error): void => {};
    const stopped = new Promise<never>((_, reject) => (stop = reject));
    stopped.catch(() => {});
    this.#sources.add(stop);
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (first && delay > 0) await Promise.race([stopped, this.#after("transfer", delay)]);
        first = false;
        const { done, value } = await Promise.race([stopped, reader.read()]);
        if (transfer === "broken") {
          if (value) controller.enqueue(value.slice(0, Math.ceil(value.byteLength / 2)));
          broken();
          controller.error(new Error(MESSAGE));
        } else if (done) controller.close();
        else controller.enqueue(value);
        if (done || transfer === "broken") this.#sources.delete(stop);
      },
      cancel: (reason) => {
        this.#sources.delete(stop);
        return reader.cancel(reason);
      },
    });
  }

  async #call<T, E, F>(
    operation: string,
    act: () => Promise<ResultType<T, E>>,
    failure: (operation: string) => F,
    actUnheard: () => Promise<unknown> = act,
  ): Promise<ResultType<T, E | F>> {
    const { generation } = this;
    if (generation.fading) return new Promise(() => {});
    const fate = this.#decide(operation, FATES);
    switch (fate) {
      case "ok":
        return act();
      case "refused":
        return Result.err(failure(operation));
      case "lost":
        await actUnheard();
        return Result.err(failure(operation));
      case "silent":
        await actUnheard();
        return generation.never();
      default:
        await this.#after(operation, Number(fate.slice("slow/".length)));
        return act();
    }
  }

  #decide(operation: string, domain: Domain): string {
    const { simulation, generation } = this;
    if (generation.fading || !simulation.includes("blob")) return String(domain[0]);
    const key = simulation.uniqueId(`blob:${generation.id}!blobs.${operation}`);
    const fate = String(simulation.choose(key, domain));
    if (fate === domain[0]) return fate;
    generation.note(`blobs.${operation}: ${fate}`);
    const isSlow = fate.startsWith("slow/");
    if (!isSlow) this.failed(fate);
    simulation.disturb(isSlow ? Number(fate.slice("slow/".length)) : 0);
    return fate;
  }

  #after(operation: string, delay: number): Promise<void> {
    const { simulation, generation } = this;
    const id = simulation.uniqueId(`${generation.id} waits for blobs.${operation}`);
    return new Promise((resolve) => void generation.wait(id, delay, resolve));
  }
}
