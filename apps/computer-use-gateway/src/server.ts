import { timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Result, type Result as ResultType } from "better-result";
import { z } from "zod";
import { failure, idleTimeoutSchema, decodeSessionHeader, type GatewayFailure } from "./contracts";
import type { ComputerLifecycle } from "./lifecycle";

const execution = `Run Python with top-level await in the provisioned desktop. cua, cua_tools, and display are preloaded—no imports or client setup needed.

Workflow:
1. Call provision and wait for success before executing code (initializes driver session="lilac" with capture_scope="desktop"; pass session="lilac" on every command that accepts session).
2. List commands with print(await cua_tools()), read any unfamiliar command's schema with print(await cua_tools(name)), and inspect the screen with display(await cua("get_desktop_state", session="lilac")) before acting and after short action sequences or user intervention.
3. Call commands via await cua(name, **arguments) and check result.is_error before continuing dependent actions.

Desktop input: For click, scroll, drag, move_cursor, type_text, press_key, and hotkey, pass scope="desktop" alongside session="lilac" (window scope is rejected; omit pid, window_id, and element_index). Use screenshot pixel coordinates and click a field before await cua("type_text", session="lilac", scope="desktop", text="Hello"). A window_scope_disabled error means the action used window scope; retry with scope="desktop" after checking its schema. Keep capture_scope unchanged.

Output: cua returns a ToolResult with text, images, structured_json, and is_error. display(result) emits text and screenshots; display(image_bytes, mime_type="image/png") emits raw images. Use print for text and schemas.

Lifetime & limits: Desktop state, files, and Python variables persist across calls until idle expiry, terminate, or failure; pending Python async tasks cancel when a call ends. Keep the desktop alive while awaiting user input or sharing its viewer; call terminate when done. Limits: 32000 chars code, 120s runtime, 64 KiB text, 8 images / 12 MiB base64. Uncertain execution destroys the runner—call provision for a fresh desktop, inspect the application state to determine what already completed, and never replay uncertain actions automatically.`;

type Operations = Pick<
  ComputerLifecycle,
  "isReady" | "viewer" | "provision" | "execute" | "terminate"
>;

function toolFailure(error: GatewayFailure): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: `${error.code}: ${error.message}` }],
  };
}

function metadata<T extends Record<string, string | number | boolean>>(
  result: ResultType<T, GatewayFailure>,
): CallToolResult {
  return result.match({
    ok: (value) => ({
      content: [{ type: "text", text: JSON.stringify(value) }],
      structuredContent: value,
    }),
    err: toolFailure,
  });
}

export function authorized(request: Request, secret: string) {
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function createGatewayHandler(lifecycle: Operations, bearer: string) {
  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (path === "/health")
      return new Response(lifecycle.isReady() ? "ready" : "unavailable", {
        status: lifecycle.isReady() ? 200 : 503,
      });
    if (path !== "/mcp") return new Response("Not found", { status: 404 });
    if (!authorized(request, bearer))
      return new Response("Unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": "Bearer" },
      });
    if (!lifecycle.isReady()) return new Response("Gateway unavailable", { status: 503 });
    const session = decodeSessionHeader(request.headers.get("x-lilac-session-hash"));
    const server = new McpServer({ name: "lilac-computer-use", version: "0.1.0" });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    server.registerTool(
      "viewer",
      {
        description:
          "Read this session's current desktop viewer credentials without provisioning or extending its lifetime.",
        inputSchema: z.strictObject({}),
        annotations: { readOnlyHint: true },
      },
      async () => {
        if (!session)
          return toolFailure(failure("invalid", "Missing or invalid Lilac session header"));
        return lifecycle.viewer(session).match({
          ok: (value) => ({
            content: [{ type: "text", text: JSON.stringify(value) }],
            structuredContent: value,
          }),
          err: toolFailure,
        });
      },
    );
    server.registerTool(
      "provision",
      {
        description:
          "Create this Lilac session's ephemeral desktop or reuse and refresh its existing one. Wait for success before calling execute. Returns generation, viewer_url, viewer_password, created, idle_timeout_seconds, and expires_at (created: false means the existing desktop was reused).",
        inputSchema: z.strictObject({
          idle_timeout_seconds: idleTimeoutSchema
            .optional()
            .describe(
              "Idle expiry in seconds (1-86400; default: 3600 on creation, preserves existing timeout on reuse unless supplied).",
            ),
        }),
      },
      async (args, extra) => {
        if (!session)
          return toolFailure(failure("invalid", "Missing or invalid Lilac session header"));
        return metadata(
          await lifecycle.provision(
            session,
            args.idle_timeout_seconds,
            AbortSignal.any([request.signal, extra.signal]),
          ),
        );
      },
    );
    server.registerTool(
      "execute",
      {
        description: execution,
        inputSchema: z.strictObject({
          code: z
            .string()
            .max(32000)
            .describe(
              "Python source with top-level await using preloaded cua, cua_tools, and display (max 32000 chars).",
            ),
        }),
      },
      async (args, extra) => {
        if (!session)
          return toolFailure(failure("invalid", "Missing or invalid Lilac session header"));
        return (
          await lifecycle.execute(
            session,
            args.code,
            AbortSignal.any([request.signal, extra.signal]),
          )
        ).match<CallToolResult>({ ok: (value) => value, err: toolFailure });
      },
    );
    server.registerTool(
      "terminate",
      {
        description:
          "Remove this Lilac session's desktop, files, and Python state when the desktop task is complete. Keep it alive while awaiting user input or sharing its viewer for assistance. Succeeds if already absent. A later provision creates a fresh desktop with new credentials.",
        inputSchema: z.strictObject({}),
      },
      async () => {
        if (!session)
          return toolFailure(failure("invalid", "Missing or invalid Lilac session header"));
        return metadata((await lifecycle.terminate(session)).map(() => ({ status: "terminated" })));
      },
    );
    const result = await Result.tryPromise({
      try: async () => {
        await server.connect(transport);
        return await transport.handleRequest(request);
      },
      catch: () => failure("unavailable", "MCP request failed"),
    });
    await server.close();
    return result.match({
      ok: (response) => response,
      err: () => new Response("MCP request failed", { status: 500 }),
    });
  };
}
