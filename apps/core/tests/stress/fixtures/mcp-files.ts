/** An MCP server over stdio whose one tool returns a file as text. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "stress-files", version: "1.0.0" });
server.registerTool(
  "show",
  { description: "Show a file.", inputSchema: { path: z.string() } },
  async ({ path }) => ({ content: [{ type: "text", text: await Bun.file(path).text() }] }),
);
await server.connect(new StdioServerTransport());
