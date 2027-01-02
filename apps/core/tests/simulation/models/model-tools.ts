import type { ToolSet } from "ai";
import { jsonSchema, tool } from "ai";
import type { Generation, Simulation } from "../engine/simulation";
import type { ModelConduct } from "./model-conduct";
import type { ModelStreams } from "./model-stream";

export const TOOL = "effect";
export const SEND_FILE = "send-file";
/** What a result has besides its first words where the context window is small. In characters. */
const LARGE_RESULT = 2_700;

export type ToolRun = {
  /** The step that the model wanted. A repeated step has the same. */
  readonly step: string;
  readonly toolCallId: string;
  readonly deliveryId: string;
  readonly generation: Generation;
  /** When Core started it. Its effect can come later, because the call was on its way. */
  readonly startedAt: number;
  /** Whether it says that it could not do its work. */
  readonly isUpset?: boolean;
};

/** What Core tells its tools of the request that it works on. */
export function deliveryOf(context: unknown): string {
  if (typeof context !== "object" || context === null || !("requestDeliveryId" in context))
    return "";
  return String(context.requestDeliveryId);
}

/** What the model can use in every case. */
export function modelTools(
  model: {
    readonly simulation: Simulation;
    readonly conduct: ModelConduct;
    readonly streams: ModelStreams;
    readonly tools: ToolRun[];
    readonly begunFiles: string[];
    readonly sentFiles: string[];
    readonly filesInPlace: Map<string, string>;
  },
  generation: Generation,
  sendFile: (file: string, context: unknown) => Promise<void>,
): ToolSet {
  const { simulation, conduct, streams } = model;
  const filler = conduct.kind === "small" ? ` ${"and more ".repeat(LARGE_RESULT / 9)}` : "";
  const effect = tool({
    description: "Has an effect",
    inputSchema: jsonSchema<object>({
      type: "object",
      properties: {},
      additionalProperties: false,
    }),
    execute: async (_input, { toolCallId, context, abortSignal }) => {
      const step = toolCallId.slice(0, toolCallId.lastIndexOf("/"));
      const deliveryId = deliveryOf(context);
      const isUpset = conduct.isUpset(generation, toolCallId);
      const { now: startedAt } = simulation;
      streams.hear(generation, deliveryId);
      const { answer: done } = generation.exchange(
        "tool",
        toolCallId,
        (reply) => {
          model.tools.push({ step, toolCallId, deliveryId, generation, startedAt, isUpset });
          simulation.note(`${step} has its effect`);
          reply({ value: `${toolCallId} is done${filler}` });
        },
        { resend: "always", describe: () => JSON.stringify(`${toolCallId} is done`) },
      );
      await streams.work(generation, toolCallId);
      const hang = conduct.hangOf(generation, toolCallId, ["no", "at once", "deaf"]);
      if (hang !== "no")
        await streams.hang({ generation, deliveryId }, toolCallId, hang, abortSignal);
      const result = await done;
      streams.hear(generation, deliveryId);
      if (isUpset) throw new Error(`${result}, but it has failed`);
      return result;
    },
  });
  const send = tool({
    description: "Adds a file to the answer",
    inputSchema: jsonSchema<{ readonly file: string }>({
      type: "object",
      properties: { file: { type: "string" } },
      required: ["file"],
      additionalProperties: false,
    }),
    execute: async ({ file }, { toolCallId, context }) => {
      model.begunFiles.push(file);
      model.filesInPlace.delete(file);
      try {
        await sendFile(file, context);
        model.sentFiles.push(file);
        model.filesInPlace.set(file, toolCallId);
      } catch (error) {
        // A real model says so in its answer. This one goes on, so the answer comes without the file.
        generation.note(`cannot send ${file}: ${error instanceof Error ? error.message : ""}`);
      }
      return `${toolCallId} is done`;
    },
  });
  return { [TOOL]: effect, [SEND_FILE]: send };
}
