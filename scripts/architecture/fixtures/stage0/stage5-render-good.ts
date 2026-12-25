import type { ToolProjection } from "./stage5-tools.ts";

export function renderToolProjection(projection: ToolProjection): string {
  switch (projection.kind) {
    case "bash":
      return projection.command;
    case "read":
      return projection.path;
    case "malformed-known-tool":
    case "unknown-tool":
      return projection.preview;
  }
}
