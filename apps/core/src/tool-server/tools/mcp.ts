import { z } from "zod";
import { Panic, Result, type Result as ResultType } from "better-result";
import {
  serverToolFailure,
  type ServerToolFailure,
  type ServerToolResult,
} from "@stanley2058/lilac-plugin-runtime";
import { defineServerTool } from "@stanley2058/lilac-surface-contracts/server-tool";
import { preserveToolPanic } from "@stanley2058/lilac-utils/tool-result-adapters";

import {
  MCP_CONFIG_VERSION,
  McpConfigError,
  mcpServerIdSchema,
  mcpServerInputSchemaV1,
  parseMcpConfigDocument,
  parseMcpConfigYaml,
  readMcpConfigFile,
  type McpOAuthCallbackControl,
  type McpOAuthProviderService,
  type McpRegistryApi,
  type McpRegistryConfigStatus,
  type McpReloadOutcome,
  type McpServerDefinition,
  type McpServerInputV1,
  type McpServerStatus,
  type UniversalMcpConfig,
} from "@stanley2058/lilac-mcp";
import type { ConfigPatchOperation } from "@stanley2058/lilac-utils/config-document";
import type { ServerTool } from "@stanley2058/lilac-surface-contracts/server-tool";
import { ConfigFileError, type ConfigFiles } from "../../runtime/config-files";
import { zodObjectToCliLines } from "./zod-cli";

const emptyInputSchema = z.strictObject({});
const serverIdInputSchema = z.strictObject({
  serverId: mcpServerIdSchema.describe("Configured MCP server ID (letters, digits, '_', or '-')."),
});
const optionalServerIdInputSchema = z.strictObject({
  serverId: mcpServerIdSchema
    .optional()
    .describe("Configured MCP server ID; omit for all servers."),
});

function captureMcpFailure(cause: unknown): { readonly cause: Error | Panic } {
  if (Panic.is(cause)) return { cause };
  if (cause instanceof Error) return { cause };
  return { cause: new Error(String(cause), { cause }) };
}

const [stdioServerInputSchema, httpServerInputSchema] = mcpServerInputSchemaV1.options;
const mcpAddInputSchema = z.discriminatedUnion("transport", [
  stdioServerInputSchema.extend({
    serverId: mcpServerIdSchema.describe("Configured MCP server ID."),
  }),
  httpServerInputSchema.extend({
    serverId: mcpServerIdSchema.describe("Configured MCP server ID."),
  }),
]);

type McpServerChange = {
  readonly serverId: string;
  /** Absent to remove the server. */
  readonly server?: {
    readonly input: McpServerInputV1;
    readonly definition: McpServerDefinition;
  };
};

type McpServerChangeResult = {
  readonly changed: boolean;
  readonly replaced: boolean;
  readonly config: UniversalMcpConfig;
};

const MAX_CONFIG_CHANGE_ATTEMPTS = 5;

function serverPatchOperation(
  previous: UniversalMcpConfig,
  { serverId, server }: McpServerChange,
): ConfigPatchOperation {
  const path = ["servers", serverId];
  if (server) return { op: "set", path, value: server.input };
  // Removing the last entry would drop `servers` together with the comments in and above it.
  if (Object.keys(previous.servers).length === 1)
    return { op: "set", path: ["servers"], value: {} };
  return { op: "unset", path };
}

type McpManagementProviders = Pick<McpOAuthProviderService, "reconcile" | "startAuthorization">;

function safeStatus(status: McpServerStatus): McpServerStatus {
  if (status.status === "available") {
    return {
      serverId: status.serverId,
      transport: status.transport,
      status: status.status,
      toolCount: status.toolCount,
    };
  }
  return {
    serverId: status.serverId,
    transport: status.transport,
    status: status.status,
    phase: status.phase,
    error: status.error,
  };
}

function safeConfigStatus(status: McpRegistryConfigStatus): McpRegistryConfigStatus {
  return status.status === "valid"
    ? { status: "valid" }
    : { status: "invalid", error: status.error };
}

function safeReloadOutcomes(outcomes: readonly McpReloadOutcome[]): readonly McpReloadOutcome[] {
  return outcomes.map((outcome) => ({
    serverId: outcome.serverId,
    reconciliation: outcome.reconciliation,
    result: outcome.result,
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
  }));
}

function mcpFailure(kind: ServerToolFailure["kind"], message: string): ServerToolFailure {
  return serverToolFailure({
    kind,
    code: `mcp_${kind}`,
    message,
    retryable: kind === "unavailable" || kind === "timeout",
  });
}

function mapMcpFailure(kind: ServerToolFailure["kind"]): (error: Error) => ServerToolFailure {
  return (error) => {
    if (Panic.is(error)) return preserveToolPanic(error);
    return mcpFailure(kind, error.message);
  };
}

export class McpManagement implements ServerTool {
  id = "mcp";
  private readonly serverTool: ServerTool;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly params: {
      readonly registry: McpRegistryApi;
      readonly providers: McpManagementProviders;
      readonly callback?: McpOAuthCallbackControl;
      readonly files: ConfigFiles;
    },
  ) {
    this.serverTool = defineServerTool({
      id: this.id,
      callables: ({ callable }) => ({
        "mcp.list": callable({
          name: "MCP List",
          description:
            "List configured MCP server IDs with transport and auth type (non-sensitive metadata only).",
          inputSchema: emptyInputSchema,
          run: () => this.callList(),
        }),
        "mcp.add": callable({
          name: "MCP Add",
          description:
            "Atomically add or replace an HTTP or stdio MCP server in mcp-config.yaml, reconcile OAuth providers, and reload it. Load the mcp-management skill before changing servers. Never put literal secrets in env or headers; use {env: NAME} or {file: PATH} value sources.",
          inputSchema: mcpAddInputSchema,
          primaryPositional: "serverId",
          cli: {
            input: [
              ...zodObjectToCliLines(mcpAddInputSchema),
              'Example (http): tools mcp.add docs --transport=http --url=https://example.com/mcp --headers:json=\'{"Authorization":{"env":"DOCS_TOKEN","prefix":"Bearer "}}\'',
              'Example (http+oauth): tools mcp.add linear --transport=http --url=https://mcp.linear.app/mcp --auth:json=\'{"type":"oauth","grant":"authorization_code","client":{"type":"dynamic"}}\'',
              'Example (stdio): tools mcp.add fs --transport=stdio --command=npx --args:json=\'["-y","@modelcontextprotocol/server-filesystem","/data/workspace"]\'',
            ],
          },
          run: (input) => this.callAdd(input),
        }),
        "mcp.remove": callable({
          name: "MCP Remove",
          description:
            "Atomically remove an MCP server from mcp-config.yaml and reload it. Stored OAuth credentials are retained.",
          inputSchema: serverIdInputSchema,
          primaryPositional: "serverId",
          run: (input) => this.callRemove(input),
        }),
        "mcp.status": callable({
          name: "MCP Status",
          description:
            "Show connection status, tool count, and OAuth callback state for one configured MCP server or all servers.",
          inputSchema: optionalServerIdInputSchema,
          primaryPositional: "serverId",
          run: (input) => this.callStatus(input),
        }),
        "mcp.auth": callable({
          name: "MCP Auth",
          description:
            "Start authorization-code OAuth for an HTTP MCP server and return a one-time authorization URL for the user to open in a browser.",
          inputSchema: serverIdInputSchema,
          primaryPositional: "serverId",
          run: (input) => this.callAuth(input),
        }),
        "mcp.reload": callable({
          name: "MCP Reload",
          description:
            "Reconcile OAuth providers from mcp-config.yaml and reload one MCP server or all configured servers.",
          inputSchema: optionalServerIdInputSchema,
          primaryPositional: "serverId",
          run: (input) => this.callReload(input),
        }),
      }),
    });
  }

  async init(): Promise<void> {
    await this.serverTool.init();
  }

  async destroy(): Promise<void> {
    await this.serverTool.destroy();
  }

  async list() {
    return this.serverTool.list();
  }

  async call(callableId: string, rawInput: Record<string, unknown>): Promise<ServerToolResult> {
    return this.serverTool.call(callableId, rawInput);
  }

  private async callList(): Promise<ServerToolResult> {
    return (await readMcpConfigFile(this.params.files.filePath("mcp")))
      .mapError(mapMcpFailure("unavailable"))
      .map((snapshot) => ({
        servers: Object.values(snapshot.config.servers)
          .sort((left, right) => left.id.localeCompare(right.id))
          .map((server) => ({
            serverId: server.id,
            transport: server.transportConfig.transport,
            authentication:
              server.transportConfig.transport === "http"
                ? (server.transportConfig.auth?.grant ?? "none")
                : "none",
          })),
      }));
  }

  private async callAdd(input: z.output<typeof mcpAddInputSchema>): Promise<ServerToolResult> {
    const { serverId, ...transport } = input;
    const parsed = parseMcpConfigDocument({
      configVersion: MCP_CONFIG_VERSION,
      servers: { [serverId]: transport },
    });
    if (!parsed.ok) {
      return Result.err(
        mcpFailure("usage", `Could not normalize MCP server input: ${parsed.issues.join("; ")}`),
      );
    }
    const server = parsed.config.servers[serverId];
    if (!server)
      return Result.err(
        mcpFailure("internal", `Could not normalize MCP server ${JSON.stringify(serverId)}`),
      );

    return await this.enqueueManagementOperation(async () => {
      return Result.gen(
        async function* (this: McpManagement) {
          const mutation = yield* Result.await(
            this.changeServer({ serverId, server: { input: transport, definition: server } }),
          );
          yield* Result.await(this.waitUntilRegistryInitialized());
          yield* this.reconcileProviders(mutation.config);
          const reload = safeReloadOutcomes(
            yield* (await this.params.registry.reload(serverId)).mapError(
              mapMcpFailure("unavailable"),
            ),
          );
          let mutationResult: "replaced" | "added" | "unchanged" = "unchanged";
          if (mutation.changed) {
            mutationResult = mutation.replaced ? "replaced" : "added";
          }
          return Result.ok({
            mutation: {
              type: "upsert" as const,
              serverId,
              changed: mutation.changed,
              result: mutationResult,
            },
            reload,
          });
        }.bind(this),
      );
    });
  }

  private async callRemove({
    serverId,
  }: z.output<typeof serverIdInputSchema>): Promise<ServerToolResult> {
    return await this.enqueueManagementOperation(async () => {
      return Result.gen(
        async function* (this: McpManagement) {
          const mutation = yield* Result.await(this.changeServer({ serverId }));
          yield* Result.await(this.waitUntilRegistryInitialized());
          yield* this.reconcileProviders(mutation.config);
          const reload = safeReloadOutcomes(
            yield* (await this.params.registry.reload(serverId)).mapError(
              mapMcpFailure("unavailable"),
            ),
          );
          return Result.ok({
            mutation: {
              type: "remove" as const,
              serverId,
              changed: mutation.changed,
              result: mutation.changed ? ("removed" as const) : ("not_found" as const),
            },
            reload,
          });
        }.bind(this),
      );
    });
  }

  private async changeServer(
    change: McpServerChange,
  ): Promise<ResultType<McpServerChangeResult, ServerToolFailure>> {
    for (let attempt = 1; ; attempt += 1) {
      const changed = await this.tryChangeServer(change);
      const conflict = changed.match({
        ok: () => false,
        err: (error) => ConfigFileError.is(error) && error.code === "conflict",
      });
      if (!conflict || attempt === MAX_CONFIG_CHANGE_ATTEMPTS)
        return changed.mapError(mapMcpFailure("unavailable"));
    }
  }

  /** Fails with a conflict when another writer changes the file after it was read here. */
  private tryChangeServer(
    change: McpServerChange,
  ): Promise<ResultType<McpServerChangeResult, ConfigFileError | McpConfigError>> {
    return Result.gen(async function* (this: McpManagement) {
      const { files } = this.params;
      const { text, revision } = yield* Result.await(files.read("mcp"));
      const previous = yield* this.parseConfig(text);
      const current = previous.servers[change.serverId];
      const replaced = current !== undefined;
      if (Bun.deepEquals(current, change.server?.definition))
        return Result.ok({ changed: false, replaced, config: previous });
      const { changed, document } = yield* Result.await(
        files.patch({
          kind: "mcp",
          operations: [serverPatchOperation(previous, change)],
          expectedRevision: revision,
        }),
      );
      const config = yield* this.parseConfig(document.text);
      return Result.ok({ changed, replaced, config });
    }, this);
  }

  private parseConfig(text: string): ResultType<UniversalMcpConfig, McpConfigError> {
    const parsed = parseMcpConfigYaml(text);
    if (parsed.ok) return Result.ok(parsed.config);
    return Result.err(
      new McpConfigError({
        configPath: this.params.files.filePath("mcp"),
        issues: parsed.issues,
      }),
    );
  }

  private callStatus({ serverId }: z.output<typeof optionalServerIdInputSchema>) {
    const statuses = this.params.registry
      .list()
      .filter((status) => serverId === undefined || status.serverId === serverId)
      .map(safeStatus);
    const configStatus = this.params.registry.getConfigStatus?.() ?? { status: "valid" as const };
    const callback = this.params.callback?.getStatus();
    return Result.ok({
      config: safeConfigStatus(configStatus),
      statuses,
      ...(callback ? { callback } : {}),
    });
  }

  private async callAuth({
    serverId,
  }: z.output<typeof serverIdInputSchema>): Promise<ServerToolResult> {
    const callback = this.params.callback;
    if (!callback) {
      return Result.err(
        mcpFailure(
          "unavailable",
          "MCP OAuth callback listener is not configured. Restart Lilac Core, then retry mcp.auth.",
        ),
      );
    }
    const callbackStatus = callback.start();
    if (callbackStatus.status === "unavailable") {
      return Result.err(
        mcpFailure(
          "unavailable",
          `MCP OAuth callback listener is unavailable on ${callbackStatus.hostname}:${callbackStatus.port}. Ensure the port is free, then retry mcp.auth.`,
        ),
      );
    }
    return (
      await Result.tryPromise({
        try: () => this.params.providers.startAuthorization(serverId),
        catch: captureMcpFailure,
      })
    )
      .mapError(({ cause }) => {
        if (Panic.is(cause)) return preserveToolPanic(cause);
        return mcpFailure("unavailable", cause.message);
      })
      .map((result) =>
        result.status === "authorized"
          ? { status: result.status }
          : {
              status: result.status,
              authorizationUrl: result.authorizationUrl,
              callbackUrl: result.callbackUrl,
            },
      );
  }

  private async callReload({
    serverId,
  }: z.output<typeof optionalServerIdInputSchema>): Promise<ServerToolResult> {
    return await this.enqueueManagementOperation(async () => {
      return Result.gen(
        async function* (this: McpManagement) {
          yield* Result.await(this.waitUntilRegistryInitialized());
          const read = await readMcpConfigFile(this.params.files.filePath("mcp"));
          yield* read.match<ResultType<void, ServerToolFailure>>({
            err: () => Result.ok(undefined),
            ok: (snapshot) => this.reconcileProviders(snapshot.config),
          });
          const reload = yield* (await this.params.registry.reload(serverId)).mapError(
            mapMcpFailure("unavailable"),
          );
          return Result.ok({ reload: safeReloadOutcomes(reload) });
        }.bind(this),
      );
    });
  }

  private enqueueManagementOperation<T>(
    operation: () => Promise<ResultType<T, ServerToolFailure>>,
  ): Promise<ResultType<T, ServerToolFailure>> {
    const result = this.mutationQueue.then(operation);
    this.mutationQueue = Promise.allSettled([result]).then(() => undefined);
    return result;
  }

  private reconcileProviders(
    config: Parameters<McpManagementProviders["reconcile"]>[0],
  ): ResultType<void, ServerToolFailure> {
    return Result.try({
      try: () => this.params.providers.reconcile(config),
      catch: captureMcpFailure,
    }).mapError(({ cause }) => {
      if (Panic.is(cause)) return preserveToolPanic(cause);
      return mcpFailure("unavailable", cause.message);
    });
  }

  private async waitUntilRegistryInitialized(): Promise<ResultType<void, ServerToolFailure>> {
    const waitUntilInitialized = this.params.registry.waitUntilInitialized;
    if (!waitUntilInitialized)
      return Result.err(
        mcpFailure("unavailable", "MCP registry initialization barrier is unavailable"),
      );
    const initialized = await waitUntilInitialized.call(this.params.registry);
    return initialized.mapError(mapMcpFailure("unavailable"));
  }
}
