import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { parseMcpConfigYaml } from "../src";

describe("MCP config parsing", () => {
  it("keeps the shipped example valid", async () => {
    const source = await readFile(
      path.resolve(import.meta.dir, "../../utils/config-templates/mcp-config.example.yaml"),
      "utf8",
    );

    expect(parseMcpConfigYaml(source)).toEqual({
      ok: true,
      config: { configVersion: 1, servers: {} },
    });
  });

  it("normalizes stdio, HTTP, static OAuth, and dynamic OAuth definitions", () => {
    const parsed = parseMcpConfigYaml(`
configVersion: 1
servers:
  local-docs:
    transport: stdio
    description: "  Search local product documentation.  "
    command: bun
    args: [run, server.ts]
    cwd: /workspace
    env:
      DOCS_TOKEN: { env: DOCS_TOKEN }
  dynamic-auth:
    transport: http
    url: https://example.invalid/mcp
    auth:
      type: oauth
      grant: authorization_code
      scopes: [read, write]
      client: { type: dynamic }
  registered-auth:
    transport: http
    url: https://registered.example.invalid/mcp
    auth:
      type: oauth
      grant: authorization_code
      client:
        type: static
        clientId: lilac
        clientSecret: { file: secret/client.json, pointer: /secret }
`);

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.servers["local-docs"]?.transportConfig).toEqual({
      transport: "stdio",
      command: "bun",
      args: ["run", "server.ts"],
      cwd: "/workspace",
      env: { DOCS_TOKEN: { env: "DOCS_TOKEN" } },
    });
    expect(parsed.config.servers["local-docs"]?.description).toBe(
      "Search local product documentation.",
    );
    expect(parsed.config.servers["dynamic-auth"]?.id).toBe("dynamic-auth");
  });

  it("reads prefixed header sources and rejects non-string prefixes", () => {
    const source = `
configVersion: 1
servers:
  remote:
    transport: http
    url: https://example.invalid/mcp
    headers:
      Authorization: { env: TOKEN, prefix: "Bearer " }
      X-File: { file: secret/token.txt, prefix: "Token " }
      X-Json: { file: secret/auth.json, pointer: /token, prefix: "Basic " }
`;
    const parsed = parseMcpConfigYaml(source);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.servers.remote?.transportConfig).toMatchObject({
      headers: {
        Authorization: { env: "TOKEN", prefix: "Bearer " },
        "X-File": { file: "secret/token.txt", prefix: "Token " },
        "X-Json": { file: "secret/auth.json", pointer: "/token", prefix: "Basic " },
      },
    });
    expect(parseMcpConfigYaml(source.replace('prefix: "Bearer "', "prefix: 123")).ok).toBe(false);
    expect(parseMcpConfigYaml(source.replace('prefix: "Token "', "prefix: false")).ok).toBe(false);
  });

  it("strictly rejects unknown policy fields and malformed value sources", () => {
    const unknown = parseMcpConfigYaml(`
configVersion: 1
servers:
  local:
    transport: stdio
    command: bun
    allowProfiles: [primary]
`);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.issues.join("\n")).toContain("allowProfiles");

    const malformedSource = parseMcpConfigYaml(`
configVersion: 1
servers:
  remote:
    transport: http
    url: https://example.invalid/mcp
    headers:
      X-Token: { env: TOKEN, fallback: nope }
`);
    expect(malformedSource.ok).toBe(false);

    expect(parseMcpConfigYaml("# empty\n").ok).toBe(false);
    expect(parseMcpConfigYaml("configVersion: 2\nservers: {}\n").ok).toBe(false);
  });

  for (const transport of ["stdio", "http"] as const) {
    for (const allowSubagents of [undefined, false, true]) {
      it(`reads ${transport} subagent access ${String(allowSubagents)}`, () => {
        const source = [
          "configVersion: 1",
          "servers:",
          "  docs:",
          `    transport: ${transport}`,
          transport === "stdio" ? "    command: bun" : "    url: https://example.invalid/mcp",
          ...(allowSubagents === undefined ? [] : [`    allowSubagents: ${allowSubagents}`]),
        ].join("\n");
        const parsed = parseMcpConfigYaml(source);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) throw new Error(parsed.issues.join("\n"));
        expect(parsed.config.servers.docs?.allowSubagents).toBe(allowSubagents ?? false);
      });
    }

    for (const invalid of ['"true"', "null", "1", "[]"]) {
      it(`rejects ${transport} non-boolean subagent access ${invalid}`, () => {
        const parsed = parseMcpConfigYaml(
          [
            "configVersion: 1",
            "servers:",
            "  docs:",
            `    transport: ${transport}`,
            transport === "stdio" ? "    command: bun" : "    url: https://example.invalid/mcp",
            `    allowSubagents: ${invalid}`,
          ].join("\n"),
        );
        expect(parsed.ok).toBe(false);
        if (!parsed.ok) expect(parsed.issues.join("\n")).toContain("allowSubagents");
      });
    }
  }

  it("rejects unsupported HTTP forms and ambiguous authorization", () => {
    const unsupported = parseMcpConfigYaml(`
configVersion: 1
servers:
  remote:
    transport: http
    url: ftp://example.invalid/mcp
`);
    expect(unsupported.ok).toBe(false);

    const ambiguous = parseMcpConfigYaml(`
configVersion: 1
servers:
  remote:
    transport: http
    url: https://example.invalid/mcp
    headers: { Authorization: Bearer-token }
    auth:
      type: oauth
      grant: authorization_code
      client: { type: dynamic }
`);
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.issues.join("\n")).toContain("cannot be combined");

    const clientCredentials = parseMcpConfigYaml(`
configVersion: 1
servers:
  remote:
    transport: http
    url: https://example.invalid/mcp
    auth:
      type: oauth
      grant: client_credentials
      client:
        type: static
        clientId: service-client
        clientSecret: service-secret
`);
    expect(clientCredentials.ok).toBe(false);

    const configurableRedirect = parseMcpConfigYaml(`
configVersion: 1
servers:
  remote:
    transport: http
    url: https://example.invalid/mcp
    auth:
      type: oauth
      grant: authorization_code
      redirectUri: https://example.invalid/oauth/callback
      client: { type: dynamic }
`);
    expect(configurableRedirect.ok).toBe(false);
  });
});
