/** The part of a Bun `Worker` that its client uses, so tests can replace the thread. */
export type WorkerPort<Request> = {
  postMessage(request: Request): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
};
