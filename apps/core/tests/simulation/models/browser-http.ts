import type { Generation } from "../engine/simulation";
import { ORIGIN, type SimulatedWebServer } from "./web-server";

const OPERATIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/api\/bootstrap/u, "bootstrap"],
  [/^\/api\/uploads\//u, "upload"],
  [/^\/api\/resources\//u, "file"],
  [/^\/api\/auth\/devices\//u, "sign out a device"],
  [/^\/api\/auth\/logout-all/u, "sign out everywhere"],
  [/^\/api\/auth\/logout/u, "sign out"],
  [/^\/api\/auth\/session/u, "session"],
  [/^\/api\/auth\//u, "auth"],
];

function operationOf(path: string): string {
  return OPERATIONS.find(([pattern]) => pattern.test(path))?.[1] ?? "request";
}

/** What a client adds to each request, so that Core knows its user. */
export type Credentials = {
  readonly headers: Readonly<Record<string, string>>;
  take(headers: Headers): void;
};

/** The cookies of one browser profile for the address of Lilac. All of its tabs share them. */
export class CookieJar implements Credentials {
  readonly #cookies = new Map<string, { readonly value: string; readonly expiresAt: number }>();

  constructor(
    private readonly now: () => number,
    /** The cookie that a script of another service keeps for this address. */
    private readonly foreign: () => string | undefined = () => undefined,
  ) {}

  get headers(): Readonly<Record<string, string>> {
    const cookies = [...this.#cookies]
      .filter(([, { expiresAt }]) => expiresAt > this.now())
      .map(([name, { value }]) => `${name}=${value}`);
    cookies.push(...[this.foreign() ?? []].flat());
    return cookies.length > 0 ? { cookie: cookies.join("; ") } : {};
  }

  value(name: string): string | undefined {
    const cookie = this.#cookies.get(name);
    return cookie && cookie.expiresAt > this.now() ? cookie.value : undefined;
  }

  put(name: string, value: string, expiresAt: number): void {
    this.#cookies.set(name, { value, expiresAt });
  }

  take(headers: Headers): void {
    for (const cookie of headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split(";").map((part) => part.trim());
      const [name, ...value] = pair!.split("=");
      const age = attributes.find((attribute) => /^max-age=/iu.test(attribute));
      const lifetime = age ? Number(age.slice("max-age=".length)) * 1_000 : Infinity;
      this.put(name!, value.join("="), this.now() + lifetime);
    }
  }
}

type Send = {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body?: Uint8Array<ArrayBuffer>;
  readonly signal?: AbortSignal;
  readonly onProgress?: (loaded: number) => void;
};

/** `fetch` and `XMLHttpRequest` of one page. */
export class PageHttp {
  readonly XMLHttpRequest: new () => object;

  constructor(
    private readonly web: SimulatedWebServer,
    private readonly tab: Generation,
    private readonly credentials: Credentials,
  ) {
    const send = (input: Send) => this.#send(input);
    this.XMLHttpRequest = class extends PageUpload {
      constructor() {
        super(send);
      }
    };
  }

  /** What the browser adds to each request of this page. */
  get headers(): Record<string, string> {
    return { origin: ORIGIN, ...this.credentials.headers };
  }

  readonly fetch = async (address: string | URL, init: RequestInit = {}): Promise<Response> => {
    if (init.body) return this.tab.unsupported("fetch with a body");
    const { status, headers, body } = await this.#send({
      method: init.method ?? "GET",
      url: String(address),
      headers: new Headers(init.headers),
      signal: init.signal ?? undefined,
    });
    return new Response(body.byteLength > 0 ? body : null, { status, headers });
  };

  async #send({ url, headers, ...input }: Send) {
    const reply = await this.web.request(this.tab, {
      ...input,
      operation: operationOf(new URL(url, ORIGIN).pathname),
      url,
      headers: { ...Object.fromEntries(headers), ...this.headers },
    });
    this.credentials.take(reply.headers);
    return reply;
  }
}

type Progress = {
  readonly lengthComputable: boolean;
  readonly loaded: number;
  readonly total: number;
};

/** The part of `XMLHttpRequest` with which a page sends a file. */
class PageUpload {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  readonly upload: { onprogress: ((event: Progress) => void) | null } = { onprogress: null };
  withCredentials = false;
  status = 0;
  responseText = "";
  #target = { method: "GET", url: "/" };
  readonly #headers = new Headers();
  readonly #canceled = new AbortController();

  constructor(
    private readonly transmit: (input: Send) => ReturnType<SimulatedWebServer["request"]>,
  ) {}

  open(method: string, url: string): void {
    this.#target = { method, url };
  }

  setRequestHeader(name: string, value: string): void {
    this.#headers.set(name, value);
  }

  abort(): void {
    this.#canceled.abort();
  }

  send(file: Blob): void {
    void this.#send(file);
  }

  async #send(file: Blob): Promise<void> {
    const total = file.size;
    const progress = (loaded: number): void =>
      this.upload.onprogress?.({ lengthComputable: true, loaded, total });
    const { signal } = this.#canceled;
    const reply = await this.transmit({
      ...this.#target,
      headers: this.#headers,
      body: new Uint8Array(await file.arrayBuffer()),
      signal,
      onProgress: progress,
    }).catch(() => undefined);
    if (!reply) return signal.aborted ? this.onabort?.() : this.onerror?.();
    progress(total);
    this.status = reply.status;
    this.responseText = new TextDecoder().decode(reply.body);
    this.onload?.();
  }
}
