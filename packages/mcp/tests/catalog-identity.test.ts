import { describe, expect, it } from "bun:test";

import {
  assignCatalogToolNames,
  baseCatalogToolName,
  catalogToolStableId,
  MAX_MODEL_TOOL_NAME_LENGTH,
  type CatalogToolIdentity,
} from "../src";

describe("source-neutral catalog identity", () => {
  it("writes a versioned stable identity without delimiter characters", () => {
    const identity: CatalogToolIdentity = {
      source: "mcp",
      sourceId: "linear:team",
      rawToolName: "issue\u0000create",
    };

    expect(catalogToolStableId(identity)).toBe(
      '["lilac.catalog-tool",1,"mcp","linear:team","issue\\u0000create"]',
    );
  });

  it("uses source-qualified underscore names for plugins and MCP servers", () => {
    expect(
      baseCatalogToolName({ source: "plugin", sourceId: "github-tools", rawToolName: "pull/get" }),
    ).toBe("plugin_github_tools_pull_get");
    expect(
      baseCatalogToolName({ source: "mcp", sourceId: "linear", rawToolName: "create_issue" }),
    ).toBe("mcp_linear_create_issue");
  });

  it("keeps the plain name of a built-in tool", () => {
    const identity: CatalogToolIdentity = {
      source: "builtin",
      sourceId: "lilac",
      rawToolName: "orchestrate",
    };
    expect(baseCatalogToolName(identity)).toBe("orchestrate");
    expect(catalogToolStableId(identity)).toBe(
      '["lilac.catalog-tool",1,"builtin","lilac","orchestrate"]',
    );
  });

  it("deterministically hashes normalization collisions and reserved names", () => {
    const identities: CatalogToolIdentity[] = [
      { source: "mcp", sourceId: "a-b", rawToolName: "lookup" },
      { source: "mcp", sourceId: "a_b", rawToolName: "lookup" },
      { source: "plugin", sourceId: "safe", rawToolName: "read" },
    ];
    const forward = assignCatalogToolNames(identities, new Set(["plugin_safe_read"]));
    const reversed = assignCatalogToolNames(
      [...identities].reverse(),
      new Set(["plugin_safe_read"]),
    );

    expect([...forward.byStableId]).toEqual([...reversed.byStableId]);
    expect(forward.collisions).toEqual([]);
    expect(new Set(forward.byStableId.values()).size).toBe(3);
    expect([...forward.byStableId.values()]).not.toContain("plugin_safe_read");
  });

  it("truncates long names with a stable suffix and retains explicit reverse mapping", () => {
    const identity: CatalogToolIdentity = {
      source: "plugin",
      sourceId: "source".repeat(20),
      rawToolName: "tool".repeat(30),
    };
    const assignment = assignCatalogToolNames([identity]);
    const modelName = assignment.byStableId.get(catalogToolStableId(identity));

    expect(modelName).toBeDefined();
    expect(modelName?.length).toBeLessThanOrEqual(MAX_MODEL_TOOL_NAME_LENGTH);
    expect(assignment.byModelName.get(modelName ?? "")).toEqual(identity);
  });
});
