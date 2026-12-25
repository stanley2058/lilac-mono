import type {
  RequestContext as PluginRequestContext,
  ServerTool as PluginServerTool,
  ServerToolCallOptions as PluginServerToolCallOptions,
  ServerToolListResult,
  ServerToolResult,
} from "@stanley2058/lilac-plugin-runtime";
import {
  defineServerTool as definePluginServerTool,
  type ServerToolDefinition,
} from "@stanley2058/lilac-plugin-runtime";

import type { RegisteredSurfacePlatform } from "./types";

export type RequestContext = PluginRequestContext<RegisteredSurfacePlatform>;
export type ServerTool = PluginServerTool<RegisteredSurfacePlatform>;
export type ServerToolCallOptions = PluginServerToolCallOptions<RegisteredSurfacePlatform>;
export function defineServerTool(
  definition: ServerToolDefinition<RegisteredSurfacePlatform>,
): ServerTool {
  return definePluginServerTool<RegisteredSurfacePlatform>(definition);
}

export abstract class DefinedServerTool implements ServerTool {
  protected abstract readonly tool: ServerTool;

  get id(): string {
    return this.tool.id;
  }

  init(): Promise<void> {
    return this.tool.init();
  }

  destroy(): Promise<void> {
    return this.tool.destroy();
  }

  list(): Promise<ServerToolListResult> {
    return this.tool.list();
  }

  call(
    callableId: string,
    input: Record<string, unknown>,
    opts?: ServerToolCallOptions,
  ): Promise<ServerToolResult> {
    return this.tool.call(callableId, input, opts);
  }
}

export type {
  ServerToolHelpEntry,
  ServerToolPrimaryPositional,
  ServerToolListResult,
} from "@stanley2058/lilac-plugin-runtime";
