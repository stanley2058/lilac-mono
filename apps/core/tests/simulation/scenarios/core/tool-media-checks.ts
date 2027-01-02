import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileText } from "../../models/discord/cdn";
import type { ToolAgent } from "../../models/tools/agent";
import { valueOf } from "../../models/tools/answers";
import { markOf, PAPER, paperOf, PICTURE, pictureOf, VIDEO_FACTS } from "../../models/tools/media";
import { floodOf, VIDEO_FPS, videoPageOf } from "../../models/tools/plan-media";
import type { Check, CoreState } from "./state";
import { isNotLoaded, newAnswers, serverUseOf, type ToolAnswer } from "./tool-answers";

/** `MAX_FRAMES` in packages/execution/src/fs/read-video.ts */
const FRAMES = 32;
/** How a result begins that Core gives for a tool that did not end. */
const STOPPED = "This tool call was";
const VIDEO_DIRECTORY = /^video-/u;

type Kept = {
  readonly results: ReadonlyArray<{
    readonly status: "ok" | "error";
    readonly uri: string;
    readonly path?: string;
  }>;
};

/** A model sees the media that it asked for, and a file that it keeps is whole. */
export function toolMediaChecks(state: CoreState, agent: ToolAgent, workspace: string): Check {
  const { simulation, directory } = state;
  const answers = newAnswers(agent);
  let checked = 0;

  const violate = (invariant: string, { asked, call }: ToolAnswer, detail: string): void =>
    simulation.violation({
      invariant,
      operation: asked.kind,
      detail: `${asked.id}: ${detail}, and the result is ${call.output!.slice(0, 1_000)}`,
    });

  /** The mark of the file that a read asked for, and whether the read can fail. */
  const expectedOf = (answer: ToolAnswer): string | undefined => {
    const file = String(Reflect.get(answer.asked.input, "path"));
    if (file === PICTURE) return markOf("image/png", pictureOf(PICTURE));
    if (file === PAPER) return markOf("application/pdf", paperOf(PAPER));
    if (file.startsWith("http")) return markOf("image/png", pictureOf(answer.asked.id));
    const sent = agent.attached.find(({ uri }) => uri === file);
    return sent && markOf("application/pdf", fileText(nameOfFile(sent.filename)));
  };

  const requireMedia = (answer: ToolAnswer): void => {
    const { output = "", isError } = answer.call;
    const expected = expectedOf(answer);
    const isLocal = answer.asked.kind === "reads-media" && !simulation.includes("runner");
    const isFile = output.includes("Attached file from read");
    if (!expected || (!isFile && !isLocal) || output.startsWith(STOPPED)) return;
    if (isError || !output.includes(expected))
      violate("media-is-true", answer, `It is ${expected}`);
  };

  const requireVideo = (answer: ToolAnswer): void => {
    if (answer.asked.kind !== "watches-a-video" || isNotLoaded(answer)) return;
    const page = videoPageOf(answer.call);
    const { start = 0, modalities } = answer.asked.input as {
      readonly start?: number;
      readonly modalities?: readonly string[];
    };
    const count = Math.min(FRAMES, (VIDEO_FACTS.duration - start) * VIDEO_FPS);
    const times = modalities
      ? []
      : Array.from({ length: Math.round(count) }, (_, index) => start + index / VIDEO_FPS);
    const end = modalities ? VIDEO_FACTS.duration : start + times.length / VIDEO_FPS;
    const isTrue =
      Object.entries(VIDEO_FACTS).every(([key, value]) => Reflect.get(page, key) === value) &&
      page.start === start &&
      isNear(page.end, end) &&
      (isNear(end, VIDEO_FACTS.duration)
        ? page.nextStart === undefined
        : page.nextStart === page.end) &&
      page.frameCount === times.length &&
      page.frameTimestamps?.length === times.length &&
      times.every((time, index) => isNear(page.frameTimestamps![index], time));
    if (!isTrue)
      violate("video-page-is-true", answer, `It has ${times.length} frames from ${start}`);
  };

  const requireKept = (answer: ToolAnswer): void => {
    for (const { status, uri, path: file } of valueOf<Kept>(answer.call)?.results ?? []) {
      if (status !== "ok") continue;
      const content = existsSync(file!) ? readFileSync(file!, "utf8") : undefined;
      const sent = agent.attached.find((attached) => attached.uri === uri);
      const isWhole = sent
        ? content === fileText(nameOfFile(sent.filename))
        : content !== undefined && isOutput(content, answer.asked.id);
      if (!isWhole) violate("kept-file-is-whole", answer, `${file} has ${content?.slice(0, 200)}`);
    }
  };

  /** The output is of a call of the same step, which its first lines name. */
  const isOutput = (content: string, id: string): boolean => {
    const source = /^toolCallId: (\S+)$/mu.exec(content)?.[1] ?? "";
    const isOfStep = source.startsWith(id.slice(0, id.lastIndexOf("/")));
    return isOfStep && content.includes(`--- stdout ---\n${floodOf(source)}`);
  };

  /** Only a life that ends while it writes leaves a part. */
  const requireNoParts = (): void => {
    if (simulation.includes("cut")) return;
    for (const name of readdirSync(workspace).filter((file) => file.endsWith("-file.pdf"))) {
      const content = readFileSync(path.join(workspace, name), "utf8");
      if (content === fileText(nameOfFile(name))) continue;
      simulation.violation({
        invariant: "kept-file-is-whole",
        operation: "resource.materialize",
        detail: `${name} has only ${JSON.stringify(content)}`,
      });
    }
  };

  const requireTidy = (): void => {
    const left = readdirSync(directory, { recursive: true }).filter((name) =>
      VIDEO_DIRECTORY.test(path.basename(String(name))),
    );
    if (left.length === 0) return;
    simulation.violation({
      invariant: "no-temporary-file-stays",
      operation: "read_video",
      detail: `${left.join(" ")} is still there`,
    });
  };

  return {
    check() {
      if (checked === agent.prompts.length) return;
      checked = agent.prompts.length;
      for (const answer of answers()) {
        const { toolName } = answer.asked;
        if (toolName === "read") requireMedia(answer);
        if (toolName === "read_video") requireVideo(answer);
        if (serverUseOf(answer.asked)?.callable === "resource.materialize") requireKept(answer);
      }
      requireNoParts();
      requireTidy();
    },
  };
}

/** `channel-1-message-2-file.pdf` is the file `channel-1/message-2/file`. */
function nameOfFile(filename: string): string {
  return filename.replace(/^(channel-\d+)-(message-\d+)-(.*)\.pdf$/u, "$1/$2/$3");
}

function isNear(value: number | undefined, expected: number): boolean {
  return value !== undefined && Math.abs(value - expected) < 0.001;
}
