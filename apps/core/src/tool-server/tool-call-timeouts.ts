import { RESOURCE_MATERIALIZE_MAX_COUNT } from "@stanley2058/lilac-transcript/resource/contracts";
import { RESOURCE_ORIGIN_DOWNLOAD_MAX_MS } from "@stanley2058/lilac-transcript/resource/service";

import { IMAGE_SCRIPT_TIMEOUT_MS } from "./tools/image-script";
import { MAX_SSH_TIMEOUT_MS } from "./tools/ssh";

/** Lets the limit of the tool itself fire first, because its error says what happened. */
const TOOL_LIMIT_GRACE_MS = 60 * 1000;

/** The timeout of a built-in callable that has its own, longer limit. */
export function builtinToolCallTimeoutMs(callableId: string): number | undefined {
  switch (callableId) {
    case "ssh.run":
    case "ssh.probe":
      return MAX_SSH_TIMEOUT_MS + TOOL_LIMIT_GRACE_MS;
    case "generate.image":
      return IMAGE_SCRIPT_TIMEOUT_MS + TOOL_LIMIT_GRACE_MS;
    // Each download has its own limit, so a call for few resources ends long before this.
    case "resource.materialize":
      return RESOURCE_MATERIALIZE_MAX_COUNT * RESOURCE_ORIGIN_DOWNLOAD_MAX_MS + TOOL_LIMIT_GRACE_MS;
    default:
      return undefined;
  }
}
