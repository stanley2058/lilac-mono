import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { Logger } from "@stanley2058/simple-module-logger";
import type { createCoreRequestDelivery } from "@stanley2058/lilac-request-delivery";
import type { CoreToolPluginManager } from "../../../../src/plugins";
import type { PipelineToolServer } from "../../../../src/runtime/request-pipeline";
import type { startBusAgentRunner } from "../../../../src/surface/bridge/bus-agent-runner";
import type { RequestMessageCache } from "../../../../src/tool-server/request-message-cache";
import type { AttachmentOutputLifecycle } from "../../../../src/tools/attachment-output-lifecycle";
import type { ToolProduction } from "./production";

type RunnerInput = Parameters<typeof startBusAgentRunner>[0];

/** The tool server of one life of Core, without its sockets and the timers that watch its health. */
export type ToolServer = {
  readonly handle: (request: Request) => Promise<Response>;
  /** What the runner needs so that the commands of a request may call the server. */
  readonly authority: Required<
    Pick<RunnerInput, "requestMessageCache" | "issueControlCapability" | "expireControlCapability">
  >;
  /** What the pipeline of Core starts and stops. */
  readonly part: PipelineToolServer;
};

/** As create-core-runtime.ts builds it. */
export function attachmentLifecycle(
  { attachments, Result }: ToolProduction,
  coordinator: ReturnType<typeof createCoreRequestDelivery>["coordinator"],
): AttachmentOutputLifecycle {
  const refused = (message: string) => new attachments.AttachmentOutputLifecycleError({ message });
  return {
    registerOutputHandle({ requestDeliveryId, handle, mimeType, filename }) {
      if (!requestDeliveryId) return Result.err(refused("requestDeliveryId is missing"));
      return coordinator
        .registerOutputHandle({
          requestDeliveryId,
          handle,
          metadata: { mimeType, ...(filename ? { filename } : {}) },
        })
        .map(() => undefined)
        .mapError((error) => refused(error.message));
    },
  };
}

/** Core puts its server together when it starts. Here the first call does, as that takes most of a start's time. */
export function startToolServer(input: {
  readonly production: ToolProduction;
  readonly cache: RequestMessageCache;
  readonly pluginManager: CoreToolPluginManager;
  readonly config: CoreConfig;
  readonly workspace: string;
  readonly logger: Logger;
  readonly fatal: (error: Error) => void;
}): ToolServer {
  const { production, cache, pluginManager, config, workspace, logger, fatal } = input;
  const authority = new production.controlAuthority.RequestControlAuthority();
  const create = async () => {
    const server = production.toolServer.createToolServer({
      pluginManager,
      logger,
      reportFatalToolCallDefect: fatal,
      getConfig: () => Promise.resolve(config),
      requestMessageCache: { get: cache.get, getOrigin: cache.getOrigin },
      canonicalWorkspaceRoot: workspace,
      authorizeControlRequest: (request) => authority.authorize(request),
    });
    await server.init();
    return server;
  };
  let created: ReturnType<typeof create> | undefined;
  return {
    async handle(request) {
      created ??= create();
      return (await created).app.handle(request);
    },
    authority: {
      requestMessageCache: cache,
      issueControlCapability(request) {
        const {
          authenticatedOrigin: _origin,
          verifiedIngress: _ingress,
          requestClient,
          ...policy
        } = request;
        const cachedRequest = cache.getOrigin(request.requestId);
        const identity = production.coreRuntime.resolveRequestCapabilityIdentity({
          ...request,
          ...(cachedRequest ? { cachedRequest } : {}),
        });
        const capability = authority.issue({
          ...policy,
          ...identity,
          kind: "primary",
          platform: requestClient,
          allowedCallables: null,
        });
        return { capability, ...identity };
      },
      expireControlCapability: (requestId) => authority.expire(requestId),
    },
    part: {
      init: async () => {},
      start: async () => {},
      reload: async () => {},
      recordUnhandledRejection() {},
      stop: async () => (await created)?.stop(),
    },
  };
}
