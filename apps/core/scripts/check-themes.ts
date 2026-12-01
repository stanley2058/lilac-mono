// Validates installed themes the way Core loads them, without a running Core.
// Usage: bun apps/core/scripts/check-themes.ts [DATA_DIR]
import path from "node:path";
import { findWorkspaceRoot } from "@stanley2058/lilac-utils";
import { discoverThemes, resolveThemesDirectory } from "../src/surface/native/themes";

const dataDir =
  process.argv[2] ?? process.env.DATA_DIR ?? path.resolve(findWorkspaceRoot(), "data");
const { themes, issues } = await discoverThemes({ dataDir });
console.log(`Theme directory: ${resolveThemesDirectory(dataDir)}`);
for (const theme of themes) {
  const parts = (["light", "dark", "style"] as const).filter((part) => theme[part]);
  console.log(`ok       ${theme.id} (${theme.name}): ${parts.join(", ")}`);
}
for (const issue of issues) {
  const label = issue.level === "error" ? "invalid " : "warning ";
  console.log(`${label} ${issue.theme}${issue.file ? `/${issue.file}` : ""}: ${issue.message}`);
}
process.exitCode = issues.some((issue) => issue.level === "error") ? 1 : 0;
