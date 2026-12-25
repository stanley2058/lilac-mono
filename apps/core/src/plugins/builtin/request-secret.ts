import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import { Result } from "better-result";

import {
  createRequestSecretTool,
  formatRequestSecretToolArgs,
  SecretRequestUnavailable,
} from "../../tools/request-secret";
import {
  markBoundedBuiltinOutput,
  markDeferred,
  type CoreLevel1ToolSpec,
  type CoreToolPlugin,
} from "../types";

const REQUEST_SECRET_TOOL: CoreLevel1ToolSpec = markDeferred(
  "always use when you need a password, API key, token, or login from the user; returns private files",
  markBoundedBuiltinOutput({
    name: "request_secret",
    supportsBatch: false,
    isEnabled: ({ runtime, requestContext, runProfile }) => {
      if (runProfile !== "primary" || !runtime.requestNativeSecret) return false;
      if (requestContext?.requestClient !== "native") return false;
      // Restricted Bash cannot read the file.
      if (requestContext.safetyMode === "restricted") return false;
      return (
        requestContext.requestInitiator?.platform === "native" &&
        requestContext.requestInitiatorSessionId === requestContext.sessionId
      );
    },
    formatArgs: formatRequestSecretToolArgs,
    createTool: ({ runtime }) => {
      if (!runtime.requestNativeSecret)
        return adaptToolResultToHost(
          Result.err(
            new SecretRequestUnavailable({ message: "secret request service is unavailable" }),
          ),
        );
      return createRequestSecretTool(runtime.requestNativeSecret);
    },
  }),
);

export function createBuiltinRequestSecretPlugin(): CoreToolPlugin {
  return {
    meta: { id: "builtin-request-secret", name: "Built-in Request Secret" },
    create: () => ({ level1: [REQUEST_SECRET_TOOL], level2: [] }),
  };
}
