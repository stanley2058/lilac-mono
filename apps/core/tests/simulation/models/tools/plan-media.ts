import { kitOf, last, type Kit, type Stage } from "./kits";
import { PAPER, PICTURE, VIDEO } from "./media";
import { ARTIFACT, bash, read, server, type Maker } from "./plan";
import type { PromptedCall } from "./prompt";
import { PAGES_HOST } from "./web-service";

/** A file that a user has sent, as a prompt names it. */
export type Attached = { readonly uri: string; readonly filename: string };
export type VideoPage = {
  readonly start: number;
  readonly end: number;
  readonly nextStart?: number;
  readonly frameCount: number;
  readonly frameTimestamps: readonly number[];
};

/** More than the 32 frames of one result, so that the model has to go on. */
export const VIDEO_FPS = 10;
const FLOOD_LINES = 20_000;
const FIND_VIDEO = { query: "select:read_video", max_results: 5 };

const findVideo: Maker = () => ({ toolName: "find_tools", input: FIND_VIDEO });
const watch =
  (input: object): Maker =>
  () => ({ toolName: "read_video", input: { path: VIDEO, ...input } });
const flood: Maker = (id) => bash(`echo '${id}'; yes 'much more output' | head -n ${FLOOD_LINES}`);

export function floodOf(id: string): string {
  return `${id}\n${"much more output\n".repeat(FLOOD_LINES)}`;
}

/** What a result says of a part of a video. Its frames follow. */
export function videoPageOf({ output = "" }: PromptedCall): Partial<VideoPage> {
  const [facts = ""] = output.split("\n");
  return facts.startsWith("{") ? (JSON.parse(facts) as VideoPage) : {};
}

/** Keeps the whole output of the command before it as a file. */
const keepOutput: Stage = (done) => {
  const uri = ARTIFACT.exec(last(done).output!)?.[0];
  return uri ? [() => server("resource.materialize", { uris: [uri] })] : [];
};

/** What an agent reads that is not text, and the files that it takes out of a conversation. */
export function mediaKit(latest: () => Attached | undefined): Kit {
  // Nobody may have sent a file yet.
  const attached =
    (make: (uri: string) => readonly Maker[]): Stage =>
    () => {
      const uri = latest()?.uri;
      return uri ? make(uri) : [() => read(PICTURE)];
    };
  const keep =
    (uri: string): Maker =>
    () =>
      server("resource.materialize", { uris: [uri] });
  return kitOf(
    {
      "reads-media": [() => [() => read(PICTURE), () => read(PAPER)]],
      "reads-remote-media": [
        () => [(id) => read(`http://${PAGES_HOST}/picture.png?call=${encodeURIComponent(id)}`)],
      ],
      "reads-an-attachment": [attached((uri) => [() => read(uri)])],
      "keeps-an-attachment": [attached((uri) => [keep(uri)])],
      "keeps-an-attachment-twice-at-once": [attached((uri) => [keep(uri), keep(uri)])],
      "keeps-its-output": [() => [flood], keepOutput],
      "watches-a-video": [
        () => [findVideo],
        () => [watch({ modalities: [] })],
        () => [watch({ fps: VIDEO_FPS, resolution: 16 })],
        (done) => {
          const start = videoPageOf(last(done)).nextStart;
          return start ? [watch({ fps: VIDEO_FPS, resolution: 16, start })] : [];
        },
      ],
      "watches-nothing": [() => [findVideo], () => [watch({ path: PAPER })]],
    },
    ["attaches-a-file", "runs-slow"],
  );
}
