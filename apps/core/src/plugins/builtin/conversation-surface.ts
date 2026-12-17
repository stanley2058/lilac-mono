import type { CoreLevel1ToolSpec } from "../types";

/** Surfaces with readable threads. Thread targets also need the surface's thread-control port. */
const CONVERSATION_SURFACES: ReadonlySet<string> = new Set(["native", "discord"]);

/** Whether a run works for a surface that has conversations to read and act on. */
export function worksForConversationSurface({
  requestContext,
  runProfile,
}: Parameters<CoreLevel1ToolSpec["isEnabled"]>[0]): boolean {
  // A child's request has no surface client of its own; it acts for the surface that started it.
  const surface =
    runProfile === "primary"
      ? requestContext?.requestClient
      : requestContext?.requestInitiator?.platform;
  return surface !== undefined && CONVERSATION_SURFACES.has(surface);
}
