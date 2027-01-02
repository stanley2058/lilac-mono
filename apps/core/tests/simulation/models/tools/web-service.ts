import type { Domain } from "../../engine/decisions";
import type { Generation, Simulation } from "../../engine/simulation";

import { pictureOf } from "./media";

export const PAGES_HOST = "pages.test";
export const SEARCH_HOST = "search.test";
export const VIDEO_HOST = "video.test";
const HOSTS = [PAGES_HOST, SEARCH_HOST, VIDEO_HOST];

/**
 * What becomes of a request. Production gives up after 10 s on a page and on a search. `stalls` sends half of its
 * body and then nothing, and `cut` loses its connection there.
 */
const FATES: Domain = [
  "ok",
  "slow/4000",
  "slow/12000",
  "slow/90000",
  "stalls",
  "cut",
  "refused",
  "status/404",
  "status/429",
  "status/503",
];
/**
 * FINDING: `read` of a remote file waits for a stalled server without end (`readRemoteMedia` in
 * packages/execution/src/fs/remote-media-download.ts), and its conversation waits with it. Here the connection is lost
 * after two minutes, and cases note each one. Set this to false to have them fail.
 */
const ALLOWS_ENDLESS_DOWNLOADS = true;
const ENDLESS_MS = 120_000;
/** What `read` gets. Web tools give up after a time of their own. */
const REMOTE_FILE = "/picture.png";
/** A page that always takes longer than an impatient agent waits, but less than production does. */
const LATE_PAGE = "/late";
const LATE_MS = 6_000;
const JSON_TYPE = "application/json";
/** Past the 5 MiB that production reads of one page. */
const ENDLESS_BYTES = 5 * 1_024 * 1_024 + 1_000;

/** One request of Core to a server on the internet. */
export type Visit = {
  readonly id: string;
  /** The call of the agent that it is for. */
  readonly call: string;
  readonly generation: Generation;
  readonly url: URL;
  readonly fate: string;
  readonly beganAt: number;
  endedAt: number | undefined;
};

type Answer = { readonly type: string; readonly body: string | Uint8Array<ArrayBuffer> };

/** A page names its call in a way that no other check takes for the result of that call. */
const nameOf = (call: string): string => call.replace(/\W+/gu, "-");

/** Each line has its number, so that a part of the page tells where it is from. */
export function pageText(call: string): string {
  return Array.from({ length: 12 }, (_, index) => `line ${index + 1} of ${nameOf(call)}\n`).join(
    "",
  );
}

export function endlessText(call: string): string {
  return pageText(call).padEnd(ENDLESS_BYTES, ".");
}

export function videoOf(call: string): string {
  return `video of ${call}\n`.repeat(200);
}

export function foundText(call: string): string {
  return `found for ${call}`;
}

/** The servers on the internet that an agent works with: one with pages, one that searches, and one that makes videos. */
export class WebService {
  readonly visits: Visit[] = [];

  constructor(private readonly simulation: Simulation) {}

  serves(url: string): boolean {
    return HOSTS.includes(new URL(url).host);
  }

  async fetch(generation: Generation, request: Request): Promise<Response> {
    const { simulation } = this;
    const url = new URL(request.url);
    const sent = request.method === "POST" ? await request.clone().text() : "";
    const call = url.searchParams.get("call") ?? (sent ? callIn(sent) : madeBy(url));
    const id = simulation.uniqueId(`${generation.id}>web/${url.host}${url.pathname} for ${call}`);
    const fate = String(simulation.choose(`web:${id}`, FATES));
    const beganAt = simulation.now;
    const asker = url.searchParams.get("by") ?? call;
    const visit: Visit = { id, call: asker, generation, url, fate, beganAt, endedAt: undefined };
    this.visits.push(visit);
    const end = (): void => void (visit.endedAt ??= simulation.now);
    generation.onEnd(end);
    const answer = answerFor(url, call);
    return new Exchange(visit, request.signal, end).response(answer);
  }
}

function callIn(body: string): string {
  const { query, prompt } = JSON.parse(body) as { query?: string; prompt?: string };
  return (query ?? prompt)!;
}

function answerFor(url: URL, call: string): Answer {
  const json = (value: unknown): Answer => ({ type: JSON_TYPE, body: JSON.stringify(value) });
  switch (`${url.host}${url.pathname.replace(/\/made\/.*$/u, "/made")}`) {
    case `${PAGES_HOST}/page`:
    case `${PAGES_HOST}${LATE_PAGE}`:
      return { type: "text/plain; charset=utf-8", body: pageText(call) };
    case `${PAGES_HOST}/endless`:
      return { type: "text/plain", body: endlessText(call) };
    case `${PAGES_HOST}/picture`:
    case `${PAGES_HOST}/picture.png`:
      return { type: "image/png", body: pictureOf(call) };
    case `${SEARCH_HOST}/v2/search`:
      return json({
        success: true,
        data: {
          web: [{ url: `http://${PAGES_HOST}/page`, title: call, markdown: foundText(call) }],
        },
      });
    case `${VIDEO_HOST}/v1/videos/generations`:
      return json({ request_id: encodeURIComponent(call) });
    case `${VIDEO_HOST}/made`:
      return { type: "video/mp4", body: videoOf(call) };
    default:
      return json({ status: "done", video: { url: videoUrl(madeBy(url)), duration: 1 } });
  }
}

function madeBy(url: URL): string {
  return decodeURIComponent(decodeURIComponent(url.pathname.split("/").at(-1)!));
}

function videoUrl(call: string): string {
  return `http://${VIDEO_HOST}/made/video.mp4?call=${encodeURIComponent(call)}`;
}

/** One answer on its way. As with a real one, the signal of the request also ends its body. */
class Exchange {
  #body: ReadableStreamDefaultController<Uint8Array> | undefined;
  readonly #head = Promise.withResolvers<Response>();

  constructor(
    private readonly visit: Visit,
    private readonly signal: AbortSignal,
    private readonly ended: () => void,
  ) {}

  response({ type, body }: Answer): Promise<Response> {
    const { generation, fate, id, url } = this.visit;
    if (this.signal.aborted) this.#fail(this.signal.reason);
    this.signal.addEventListener("abort", () => this.#fail(this.signal.reason), { once: true });
    const [kind, detail] = fate.split("/");
    const usual = url.pathname === LATE_PAGE ? LATE_MS : 0;
    const wait = kind === "slow" ? Number(detail) : usual;
    if (fate !== "ok") generation.simulation.disturb(wait);
    generation.after(`${id} answers`, wait, () => {
      if (this.visit.endedAt !== undefined) return;
      if (kind === "refused") return this.#fail(new TypeError("fetch failed"));
      if (kind === "status") {
        this.ended();
        return this.#head.resolve(new Response("no", { status: Number(detail) }));
      }
      this.#send(type, typeof body === "string" ? new TextEncoder().encode(body) : body);
    });
    return this.#head.promise;
  }

  #send(type: string, bytes: Uint8Array): void {
    const { generation, fate, id } = this.visit;
    const half = Math.ceil(bytes.byteLength / 2);
    const stream = new ReadableStream<Uint8Array>({
      start: (body) => {
        this.#body = body;
        body.enqueue(bytes.slice(0, half));
      },
      cancel: () => this.ended(),
    });
    this.#head.resolve(new Response(stream, { headers: { "content-type": type } }));
    if (fate === "stalls") return this.#stall();
    generation.after(`${id} goes on`, 0, () => {
      if (this.visit.endedAt !== undefined) return;
      if (fate === "cut") return this.#fail(new TypeError("The socket connection was closed"));
      this.#body!.enqueue(bytes.slice(half));
      this.#body!.close();
      this.ended();
    });
  }

  #stall(): void {
    const { generation, id, url } = this.visit;
    if (!ALLOWS_ENDLESS_DOWNLOADS || url.pathname !== REMOTE_FILE) return;
    generation.simulation.disturb(ENDLESS_MS);
    generation.after(`${id} breaks off`, ENDLESS_MS, () => {
      if (this.visit.endedAt !== undefined) return;
      generation.note(`ALLOWED endless-download: ${id}`);
      this.#fail(new TypeError("The socket connection was closed"));
    });
  }

  #fail(reason: unknown): void {
    if (this.visit.endedAt !== undefined) return;
    this.ended();
    if (this.#body) this.#body.error(reason);
    else this.#head.reject(reason);
  }
}
