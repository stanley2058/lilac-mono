import type { Domain } from "../../engine/decisions";
import type { Generation, Simulation } from "../../engine/simulation";
import type { Attachment } from "./server";

const HOST = "https://cdn.discordapp.com/attachments/";
/** Production waits 15 s for the next bytes, and tries twice. */
const FATES: Domain = ["ok", "slow-8000", "500", "cut", "slow-20000", "gone"];

/** What a file says. A model that has read it can name it. */
export function fileText(name: string): string {
  return `%PDF-1.4 the content of ${name} is complete`;
}

/** The files whose whole content a text has. */
export function filesIn(text: string): readonly string[] {
  return [...text.matchAll(/%PDF-1\.4 the content of (\S+) is complete/gu)].map(
    (match) => match[1]!,
  );
}

/** A file that a user sends with a message. */
export function userFile(name: string): Attachment {
  const { length: size } = fileText(name);
  return {
    name: `${name.replaceAll("/", "-")}.pdf`,
    url: `${HOST}${name}`,
    size,
    type: "application/pdf",
  };
}

type Download = {
  /** The message with the file. */
  readonly message: string;
  readonly generation: Generation;
  readonly beganAt: number;
  endedAt: number | undefined;
};

/** Where Discord keeps the files of messages. */
export class DiscordCdn {
  /** The files that a download has failed to bring, by their names. */
  readonly failed = new Set<string>();
  readonly downloads: Download[] = [];

  constructor(private readonly simulation: Simulation) {}

  fetch(generation: Generation, url: URL, signal?: AbortSignal): Promise<Response> {
    if (!url.href.startsWith(HOST)) return generation.unsupported(`a download of ${url.href}`);
    const name = url.pathname.slice("/attachments/".length);
    const id = this.simulation.uniqueId(`${generation.id}>cdn/${name}`);
    const fate = String(this.simulation.choose(`download:${id}`, FATES));
    if (fate !== "ok") this.failed.add(name);
    const download: Download = {
      message: name.slice(0, name.lastIndexOf("/")),
      generation,
      beganAt: this.simulation.now,
      endedAt: undefined,
    };
    this.downloads.push(download);
    const response = Promise.withResolvers<Response>();
    const fail = (): void => {
      download.endedAt ??= this.simulation.now;
      response.reject(new DOMException("The download was aborted", "AbortError"));
    };
    signal?.addEventListener("abort", fail, { once: true });
    const wait = fate.startsWith("slow-") ? Number(fate.slice(5)) : 0;
    generation.after(`cdn/${name} arrives`, Math.min(wait, IDLE_MS), () => {
      download.endedAt ??= this.simulation.now;
      signal?.removeEventListener("abort", fail);
      if (wait > IDLE_MS)
        return response.reject(new DOMException("The operation timed out.", "TimeoutError"));
      if (fate === "500") return response.resolve(new Response("", { status: 500 }));
      if (fate === "gone") return response.resolve(new Response("", { status: 404 }));
      response.resolve(contentOf(name, fate === "cut"));
    });
    return response.promise;
  }
}

/** The `timeout` that production gives to `fetch` of Bun, which counts from one byte to the next. */
const IDLE_MS = 15_000;

function contentOf(name: string, isCut: boolean): Response {
  const bytes = new TextEncoder().encode(fileText(name));
  const chunks = isCut ? [bytes.slice(0, 20)] : [bytes.slice(0, 20), bytes.slice(20)];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else if (isCut) controller.error(new Error("The socket connection was closed unexpectedly"));
      else controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Length": String(bytes.length) } });
}
