import { startConversationThreadMaterializer } from "../../src/thread-materializer-worker";
import type { ThreadMaterializerWorkerRequest } from "../../src/thread-materializer-worker-protocol";
import type { WorkerPort } from "../../src/worker-port";

export class FakeMaterializerWorker implements WorkerPort<ThreadMaterializerWorkerRequest> {
  readonly requests: ThreadMaterializerWorkerRequest[] = [];
  terminated = false;
  postFailure: unknown;
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  private readonly requestWaiters = new Map<
    number,
    (request: ThreadMaterializerWorkerRequest) => void
  >();

  postMessage(request: ThreadMaterializerWorkerRequest): void {
    if (this.postFailure !== undefined) throw this.postFailure;
    this.requests.push(request);
    this.requestWaiters.get(this.requests.length - 1)?.(request);
    this.requestWaiters.delete(this.requests.length - 1);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitMessage(data: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data }));
  }

  crash(message: string): void {
    this.onerror?.(new ErrorEvent("error", { message }));
  }

  waitForRequest(index: number): Promise<ThreadMaterializerWorkerRequest> {
    const request = this.requests[index];
    if (request) return Promise.resolve(request);
    return new Promise((resolve) => this.requestWaiters.set(index, resolve));
  }
}

export function startFakeMaterializer(beforeSpawn: (attempt: number) => void = () => {}) {
  const workers: FakeMaterializerWorker[] = [];
  let attempts = 0;
  const materializer = startConversationThreadMaterializer({
    searchDbPath: "/data/search.db",
    workerFactory: () => {
      attempts += 1;
      beforeSpawn(attempts);
      const worker = new FakeMaterializerWorker();
      workers.push(worker);
      return worker;
    },
  });
  const worker = workers[0];
  if (!worker) throw new Error("Initial materializer worker was not created");
  return { materializer, worker, workers };
}
