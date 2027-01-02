import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ToolAgent } from "../../models/tools/agent";
import { valueOf } from "../../models/tools/answers";
import { videoFile, type FetchedPage } from "../../models/tools/plan-web";
import {
  endlessText,
  foundText,
  pageText,
  videoOf,
  type WebService,
} from "../../models/tools/web-service";
import type { Check, CoreState } from "./state";
import { newAnswers, serverUseOf, type ServerUse, type ToolAnswer } from "./tool-answers";

/** What the program and the server need to hear of the end of each other. */
const GRACE_MS = 1_000;
/** How a command ends that took longer than its agent allows. */
const TIMED_OUT = '"executionError":{"type":"timeout"';

type Found = ReadonlyArray<{ readonly title: string; readonly content: string }>;
type Made = { readonly ok: boolean; readonly path: string; readonly bytes: number };

/** What the model reads of the internet is whole or says that it is not, and no request outlives its call. */
export function toolWebChecks(
  state: CoreState,
  agent: ToolAgent,
  web: WebService,
  workspace: string,
): Check {
  const { simulation } = state;
  const answers = newAnswers(agent);
  /** When the model read the result of a call. */
  const answeredAt = new Map<string, number>();

  const violate = (invariant: string, { asked, call }: ToolAnswer, detail: string): void =>
    simulation.violation({
      invariant,
      operation: asked.kind,
      detail: `${asked.id}: ${detail}, and the result is ${call.output!.slice(0, 1_000)}`,
    });

  const requirePage = (answer: ToolAnswer, { input }: ServerUse): void => {
    const page = valueOf<FetchedPage>(answer.call);
    if (!page) return;
    const url = new URL(String(input.url));
    const call = url.searchParams.get("call")!;
    const isEndless = url.pathname === "/endless";
    const text = isEndless ? endlessText(call) : pageText(call);
    const from = Number(input.startOffset ?? 0);
    const part = text.slice(from, from + Number(input.maxCharacters ?? text.length));
    const isWhole =
      url.pathname !== "/picture" &&
      page.content === part &&
      page.rearTruncated === from + part.length < text.length &&
      Boolean(page.sourceTruncated) === isEndless;
    if (!isWhole) violate("page-is-true", answer, `The page has ${JSON.stringify(part)} there`);
  };

  const requireFound = (answer: ToolAnswer): void => {
    const found = valueOf<Found>(answer.call);
    if (!found) return;
    const { id } = answer.asked;
    const [first] = found as Found;
    const isTrue = found.length === 1 && first?.content === foundText(id);
    if (!isTrue) violate("page-is-true", answer, `The search has found "${foundText(id)}"`);
  };

  const requireVideo = (answer: ToolAnswer): void => {
    const { id } = answer.asked;
    requireWholeFile(id);
    const made = valueOf<Made>(answer.call);
    if (!made?.ok) return;
    const file = path.join(workspace, videoFile(id));
    const isThere = made.path === file && made.bytes === videoOf(id).length && existsSync(file);
    if (!isThere) violate("video-is-whole", answer, `The call asked for ${videoFile(id)}`);
  };

  /** Also of a call that failed. Under the name that the agent knows, a part looks like a video. */
  const requireWholeFile = (id: string): void => {
    const file = path.join(workspace, videoFile(id));
    if (!existsSync(file) || readFileSync(file, "utf8") === videoOf(id)) return;
    simulation.violation({
      invariant: "video-is-whole",
      operation: "generate.video",
      detail: `${videoFile(id)} has a part of the video of ${id}`,
    });
  };

  const requireEnded = (): void => {
    for (const { call, id, generation, beganAt, endedAt } of web.visits.slice(-10)) {
      const since = answeredAt.get(call);
      if (endedAt !== undefined || since === undefined) continue;
      if (simulation.now <= Math.max(since, beganAt, generation.blockedUntil) + GRACE_MS) continue;
      simulation.violation({
        invariant: "request-ends-with-its-call",
        operation: agent.steps.asked.get(call)!.kind,
        detail: `${id} still waits ${simulation.now - since} ms after the model has the result of its call`,
      });
    }
  };

  return {
    check() {
      for (const answer of answers()) {
        // A command can also go on as a job, or its runner is lost and nobody knows of its end.
        const hasEnded = answer.said.kind !== "nothing" || answer.call.output?.includes(TIMED_OUT);
        if (hasEnded) answeredAt.set(answer.asked.id, simulation.now);
        const use = serverUseOf(answer.asked);
        if (use?.callable === "fetch") requirePage(answer, use);
        if (use?.callable === "search") requireFound(answer);
        if (use?.callable === "generate.video") requireVideo(answer);
      }
      requireEnded();
    },
  };
}
