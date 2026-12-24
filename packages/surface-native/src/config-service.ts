import { Result, TaggedError } from "better-result";
import type {
  McpRegistryApi,
  McpReloadOutcome,
  McpServerStatus,
} from "@stanley2058/lilac-mcp/registry-types";
import type { McpOAuthControl } from "@stanley2058/lilac-mcp/oauth-control";
import type { McpOAuthStartResult } from "@stanley2058/lilac-mcp/oauth-provider";

export type NativeConfigDocument = { kind: "core" | "mcp"; revision: string; text: string };
type NativeConfigFileError = {
  readonly code: "invalid" | "conflict" | "io";
  readonly message: string;
  readonly currentRevision?: string;
};
export type NativeConfigFiles = {
  read(
    kind: NativeConfigDocument["kind"],
  ): Promise<Result<NativeConfigDocument, NativeConfigFileError>>;
  save(input: {
    readonly kind: NativeConfigDocument["kind"];
    readonly text: string;
    readonly expectedRevision: string;
  }): Promise<Result<NativeConfigDocument, NativeConfigFileError>>;
};

export class NativeConfigError extends TaggedError("NativeConfigError")<{
  code: "forbidden" | "invalid" | "conflict" | "io" | "reload" | "not-found";
  message: string;
  currentRevision?: string;
}> {}

function failure(code: NativeConfigError["code"], message: string): NativeConfigError {
  return new NativeConfigError({ code, message });
}

function fromFileError(error: NativeConfigFileError): NativeConfigError {
  return new NativeConfigError({
    code: error.code,
    message: error.message,
    ...(error.currentRevision ? { currentRevision: error.currentRevision } : {}),
  });
}

export class NativeConfigService {
  constructor(
    private readonly options: {
      files: NativeConfigFiles;
      ownerId: string;
      registry: Pick<McpRegistryApi, "reload" | "list">;
      mcpOAuth?: McpOAuthControl;
    },
  ) {}

  async read(
    userId: string,
    kind: NativeConfigDocument["kind"],
  ): Promise<Result<NativeConfigDocument, NativeConfigError>> {
    if (userId !== this.options.ownerId)
      return Result.err(failure("forbidden", "Only the owner can read configuration"));
    return (await this.options.files.read(kind)).mapError(fromFileError);
  }

  async save(
    userId: string,
    input: { kind: NativeConfigDocument["kind"]; text: string; expectedRevision: string },
  ): Promise<Result<NativeConfigDocument, NativeConfigError>> {
    if (userId !== this.options.ownerId)
      return Result.err(failure("forbidden", "Only the owner can change configuration"));
    return (await this.options.files.save(input)).mapError(fromFileError);
  }

  async reloadMcp(userId: string): Promise<Result<readonly McpReloadOutcome[], NativeConfigError>> {
    if (userId !== this.options.ownerId)
      return Result.err(failure("forbidden", "Only the owner can reload MCP configuration"));
    // A server saved with OAuth needs its provider before the registry connects it.
    await this.options.mcpOAuth?.reconcile();
    const result = await this.options.registry.reload();
    return result.mapError((error) => failure("reload", error.message));
  }

  mcpStatus(
    userId: string,
  ): Result<{ servers: readonly McpServerStatus[]; oauthCallbackUrl?: string }, NativeConfigError> {
    if (userId !== this.options.ownerId)
      return Result.err(failure("forbidden", "Only the owner can read MCP status"));
    const callbackUrl = this.options.mcpOAuth?.callbackUrl;
    return Result.ok({
      servers: this.options.registry.list(),
      ...(callbackUrl ? { oauthCallbackUrl: callbackUrl } : {}),
    });
  }

  async authorizeMcp(
    userId: string,
    serverId: string,
  ): Promise<Result<McpOAuthStartResult, NativeConfigError>> {
    if (userId !== this.options.ownerId)
      return Result.err(failure("forbidden", "Only the owner can sign in to MCP servers"));
    const oauth = this.options.mcpOAuth;
    if (!oauth) return Result.err(failure("invalid", "MCP OAuth is not available"));
    const started = await oauth.authorize(serverId);
    // Owner-facing details, such as a server without client registration, explain the next step.
    return started.mapError((error) =>
      failure(error.code === "not-found" ? "not-found" : "invalid", error.message),
    );
  }
}
