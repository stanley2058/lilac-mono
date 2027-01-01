import type { RequestContext } from "@stanley2058/lilac-surface-contracts/server-tool";
import { jsonSchema, tool, type ToolSet } from "ai";
import type { RequestPipeline } from "../../../src/runtime/request-pipeline";
import type { Generation, Simulation } from "../engine/simulation";
import type { ExtendCore } from "./core-extension";
import {
  deliveryOf,
  type Act,
  type ModelCall,
  type ModelExtension,
  type Prompt,
  type SimulatedModel,
  type UsualAct,
} from "./language-model";

const POST = "post";

/** A message that a tool has sent into a conversation. */
export type Post = {
  readonly text: string;
  readonly threadId: string;
  /** Core holds it back until the request of the tool has ended. */
  readonly isHeld: boolean;
  readonly deliveryId: string;
  /** What Core has said of it. Nothing after a crash. */
  result: "sent" | "queued" | "refused" | undefined;
};

type Input = { readonly threadId: string; readonly isHeld: boolean };

/** A model with a tool that writes into any conversation of its user, through the adapter of production. */
export class SimulatedPosts implements ModelExtension {
  readonly posts: Post[] = [];
  readonly #pipelines = new WeakMap<Generation, RequestPipeline>();

  constructor(
    private readonly simulation: Simulation,
    private readonly model: SimulatedModel,
    /** The conversations that are left, in the order of their creation. */
    private readonly threads: () => readonly string[],
  ) {
    model.extension = this;
  }

  readonly extendCore: ExtendCore = ({ generation, pipeline }) => {
    this.#pipelines.set(generation, pipeline);
    return {};
  };

  act(_call: ModelCall, _prompt: Prompt, usual: UsualAct): Act {
    if (!("toolCallId" in usual)) return usual;
    const { simulation } = this;
    const { toolCallId } = usual;
    const wanted = simulation.choose(`uses:${toolCallId}`, ["effect", "post", "held post"]);
    const threads = this.threads();
    if (wanted === "effect" || threads.length === 0) return usual;
    const places = threads.map((_, index) => index) as [number];
    const place = Number(simulation.choose(`place:${toolCallId}`, places));
    const input: Input = { threadId: threads[place]!, isHeld: wanted === "held post" };
    return { toolCallId, toolName: POST, input };
  }

  tools(generation: Generation): ToolSet {
    return {
      [POST]: tool({
        description: "Writes into a conversation",
        inputSchema: jsonSchema<Input>({
          type: "object",
          properties: { threadId: { type: "string" }, isHeld: { type: "boolean" } },
          required: ["threadId", "isHeld"],
        }),
        execute: async (input, { toolCallId, context }) => {
          const post = this.#record(generation, toolCallId, context, input);
          const native = this.#pipelines.get(generation)!.native!;
          // The tool server proves by the capability of the run that the request is one of Core.
          const authority = { ...(context as RequestContext), serverOwnedRequest: true };
          const adapter = native.nativeAdapterForContext(authority);
          const place = { platform: "native", channelId: input.threadId } as const;
          const sent = await adapter
            .unwrap()
            .sendToolMsg?.(place, { text: post.text }, { suppressRun: input.isHeld });
          post.result = sent?.isOk() ? sent.value.status : "refused";
          generation.note(`${toolCallId} posts: ${post.result}`);
          return `${toolCallId} is done`;
        },
      }),
    };
  }

  #record(generation: Generation, toolCallId: string, context: unknown, input: Input): Post {
    const deliveryId = deliveryOf(context);
    this.model.tools.push({
      step: toolCallId.slice(0, toolCallId.lastIndexOf("/")),
      toolCallId,
      deliveryId,
      generation,
      startedAt: this.simulation.now,
    });
    const text = `Post of ${toolCallId.replaceAll("/", " ").replace("ask-", "message ")}`;
    const post: Post = { ...input, text, deliveryId, result: undefined };
    this.posts.push(post);
    return post;
  }
}
