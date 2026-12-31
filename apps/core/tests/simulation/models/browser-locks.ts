import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";

/** When the browser frees the locks of a page that ended, around `OWNER_EXIT_MS` in the page's cache. */
const RELEASES: Domain = [0, 40, 1_500, 2_500];

type LockOptions = { readonly ifAvailable?: boolean; readonly signal?: AbortSignal };
type Granted = (lock: { readonly name: string } | null) => unknown;

type LockRequest = {
  readonly page: Generation;
  readonly granted: Granted;
  readonly settle: PromiseWithResolvers<unknown>;
};

export type LockRequester = {
  request(name: string, ...rest: [Granted] | [LockOptions, Granted]): Promise<unknown>;
};

/** The exclusive Web Locks of one browser profile. A lock ends with its page, but not at once. */
export class BrowserLocks {
  readonly #holders = new Map<string, LockRequest>();
  readonly #waiting = new Map<string, LockRequest[]>();

  constructor(private readonly simulation: Simulation) {}

  /** What one life of a tab sees as `navigator.locks`. */
  forPage(page: Generation): LockRequester {
    page.onEnd(() => this.#pageEnded(page));
    return {
      request: (name, ...rest) => {
        const [options, granted] = rest.length === 1 ? [{}, rest[0]] : rest;
        const settle = Promise.withResolvers<unknown>();
        const id = this.simulation.uniqueId(`${page.id} asks for ${name}`);
        // The browser decides, also while the page stands still.
        const run = () => {
          if (page.alive) this.#request(name, options, { page, granted, settle });
        };
        this.simulation.schedule({ id, at: this.simulation.now, owner: undefined, run });
        return settle.promise;
      },
    };
  }

  #request(name: string, { ifAvailable, signal }: LockOptions, request: LockRequest): void {
    if (signal?.aborted) return request.settle.reject(signal.reason);
    if (!this.#holders.has(name)) return this.#grant(name, request);
    if (ifAvailable) return this.#tell(name, request, null);
    const queue = this.#waiting.get(name) ?? [];
    this.#waiting.set(name, queue);
    queue.push(request);
    signal?.addEventListener("abort", () => {
      const index = queue.indexOf(request);
      if (index < 0) return;
      queue.splice(index, 1);
      request.settle.reject(signal.reason);
    });
  }

  #grant(name: string, request: LockRequest): void {
    this.#holders.set(name, request);
    this.#tell(name, request, { name });
  }

  #tell(name: string, request: LockRequest, lock: { name: string } | null): void {
    const { simulation } = this;
    const { page, granted, settle } = request;
    const work = async (): Promise<void> => {
      await (async () => granted(lock))().then(settle.resolve, settle.reject);
      if (this.#holders.get(name) === request) this.#release(name);
    };
    simulation.schedule({
      id: simulation.uniqueId(`${page.id} ${lock ? "gets" : "does not get"} ${name}`),
      at: simulation.now,
      owner: page,
      run: () => void work(),
    });
  }

  #release(name: string): void {
    this.#holders.delete(name);
    const next = this.#waiting.get(name)?.shift();
    if (next) this.#grant(name, next);
  }

  #pageEnded(page: Generation): void {
    for (const [name, queue] of this.#waiting)
      this.#waiting.set(
        name,
        queue.filter((request) => request.page !== page),
      );
    const held = [...this.#holders].filter(([, holder]) => holder.page === page);
    if (held.length === 0) return;
    const { simulation } = this;
    simulation.schedule({
      id: `${page.id} loses its locks`,
      at: simulation.now + Number(simulation.choose(`release:${page.id}`, RELEASES)),
      owner: undefined,
      run: () => {
        for (const [name] of held) this.#release(name);
      },
    });
  }
}
