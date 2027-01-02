import { valueOf } from "./answers";
import { kitOf, last, type Kit, type Stage } from "./kits";
import { bash, server, type Maker, type PlannedCall } from "./plan";
import { PAGES_HOST } from "./web-service";

/** Less than a page has, so that the model has to go on. */
export const PART = 120;
const PARTS = 4;
const IMPATIENT_MS = 3_000;

export type FetchedPage = {
  readonly content: string;
  readonly length: number;
  readonly rearTruncated: boolean;
  readonly sourceTruncated?: boolean;
};

const urlOf = (page: string, call: string): string =>
  `http://${PAGES_HOST}/${page}?call=${encodeURIComponent(call)}`;
const fetchPage =
  (page: string, input: object = {}): Maker =>
  (id) =>
    server("fetch", { url: urlOf(page, id), mode: "fetch", ...input });
const video = (id: string): PlannedCall =>
  server("generate.video", { prompt: id, path: videoFile(id) });
const search = (id: string): PlannedCall => server("search", { query: id });

/** Ends the command before the slowest of its servers answers. */
const impatiently =
  (make: Maker): Maker =>
  (id) =>
    bash(String(Reflect.get(make(id).input, "command")), { timeoutMs: IMPATIENT_MS });

/** The file that a call asks for. */
export function videoFile(id: string): string {
  return `videos/${id.replace(/\W+/gu, "-")}.mp4`;
}

/** The part of the page after the one before. A page is the one of the first call that asked for it. */
const nextPart: Stage = (done) => {
  const part = valueOf<FetchedPage>(last(done));
  if (!part?.rearTruncated) return [];
  const read = done.reduce(
    (sum, call) => sum + (valueOf<FetchedPage>(call)?.content?.length ?? 0),
    0,
  );
  const url = urlOf("page", done[0]!.id);
  return [
    (id) =>
      server("fetch", {
        url: `${url}&by=${encodeURIComponent(id)}`,
        mode: "fetch",
        maxCharacters: PART,
        startOffset: read,
      }),
  ];
};

/** What an agent asks of servers on the internet, which are slow, fail, or send half of an answer. */
export function webKit(): Kit {
  return kitOf(
    {
      "fetches-a-page": [() => [fetchPage("page")]],
      "fetches-in-parts": [
        () => [fetchPage("page", { maxCharacters: PART })],
        ...Array.from({ length: PARTS - 1 }, () => nextPart),
      ],
      "fetches-two-at-once": [() => [fetchPage("page"), fetchPage("page")]],
      "fetches-without-end": [() => [fetchPage("endless", { maxCharacters: PART })]],
      "fetches-a-picture": [() => [fetchPage("picture")]],
      "fetches-impatiently": [() => [impatiently(fetchPage("late"))]],
      searches: [() => [search]],
      "makes-a-video": [() => [video]],
      "makes-a-video-impatiently": [() => [impatiently(video)]],
    },
    ["runs-slow"],
  );
}
