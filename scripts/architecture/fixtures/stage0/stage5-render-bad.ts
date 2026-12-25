import type { ToolProjection } from "./stage5-tools.ts";

export function incompleteToolProjectionSwitch(projection: ToolProjection): string {
  switch (projection.kind) {
    case "bash":
      return projection.command;
    case "read":
      return projection.path;
    case "unknown-tool":
      return projection.preview;
  }
  return "malformed";
}
