import type { SurfaceQuestionPort } from "@stanley2058/lilac-surface-contracts/question";
import { Result } from "better-result";

import type {
  SurfaceAdapter,
  SurfaceOperationResult,
} from "@stanley2058/lilac-surface-contracts/adapter";
import {
  createSurfaceWorkflowProgressPort,
  type SurfaceRequestIngress,
  type SurfaceRuntimeDescriptor,
  type SurfaceRuntimeHealthPort,
  type SurfaceWorkflowProgressPort,
} from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import type { SurfaceThreadControlPort } from "@stanley2058/lilac-surface-contracts/thread-control";
import type { NativeSurfaceAdapter } from "./adapter";
import { nativeSurfaceProtocol } from "@stanley2058/lilac-surface-contracts/native/native-protocol";

export type NativeWorkflowAdapterResolver = (
  threadId: string,
) => SurfaceOperationResult<NativeSurfaceAdapter>;

export function createNativeWorkflowProgressPort(
  resolveAdapter: NativeWorkflowAdapterResolver,
): SurfaceWorkflowProgressPort<"native"> {
  return createSurfaceWorkflowProgressPort<"native">({
    configurationRevision: "native-workflow-progress-v1",
    withAdapter: (channelId, effect) =>
      Result.gen(async function* () {
        const adapter = yield* resolveAdapter(channelId);
        return await effect(adapter);
      }),
    sessionRef: (channelId) => ({ platform: "native", channelId }),
    messageRef: ({ channelId, messageId }) => ({ platform: "native", channelId, messageId }),
  });
}

export function createNativeSurfaceRuntimeDescriptor(input: {
  readonly adapter: SurfaceAdapter;
  readonly question?: SurfaceQuestionPort<"native">;
  readonly threadControl?: SurfaceThreadControlPort;
  readonly resolveWorkflowAdapter: NativeWorkflowAdapterResolver;
  readonly requestIngress?: SurfaceRequestIngress;
  readonly health?: SurfaceRuntimeHealthPort;
}): SurfaceRuntimeDescriptor<"native"> {
  return {
    protocol: nativeSurfaceProtocol,
    adapter: input.adapter,
    ...(input.question ? { createQuestion: () => input.question! } : {}),
    ...(input.threadControl ? { createThreadControl: () => input.threadControl! } : {}),
    createWorkflowProgress: () => createNativeWorkflowProgressPort(input.resolveWorkflowAdapter),
    ...(input.requestIngress ? { requestIngress: input.requestIngress } : {}),
    ...(input.health ? { health: input.health } : {}),
  };
}
