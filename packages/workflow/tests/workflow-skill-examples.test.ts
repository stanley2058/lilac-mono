import { describe, expect, it } from "bun:test";
import path from "node:path";

import { validateWorkflowSourceUnchecked } from "../src/workflow-definition";

function validateWorkflowSource(input: Parameters<typeof validateWorkflowSourceUnchecked>[0]) {
  const result = validateWorkflowSourceUnchecked(input);
  if (result.status === "error") throw result.error;
  return result.value;
}

const SKILL_DIRECTORY = path.resolve(
  import.meta.dir,
  "../../utils/builtin-skills/workflow-authoring",
);
const SKILL_PATH = path.join(SKILL_DIRECTORY, "SKILL.md");

describe("workflow authoring skill", () => {
  it("keeps the module contract example valid against the runtime validator", async () => {
    const markdown = await Bun.file(SKILL_PATH).text();
    const match = /## Module Contract[\s\S]*?```js\n([\s\S]*?)\n```/u.exec(markdown);
    expect(match?.[1]).toBeDefined();

    const validated = validateWorkflowSource({
      name: "audit-routes",
      source: match?.[1] ?? "",
    });
    expect(validated.resources).toEqual({
      agents: { maxConcurrent: 8, maxTotal: 40 },
      waits: [],
      maxNestingDepth: 8,
      operationIdleTimeoutMs: 600_000,
    });
    expect(validated.limits.maxInputBytes).toBe(262_144);
  });

  it("links to reference files that exist", async () => {
    const markdown = await Bun.file(SKILL_PATH).text();
    expect(markdown).toContain("[REFERENCE.md](REFERENCE.md");
    expect(markdown).toContain("[RUNTIME.md](RUNTIME.md)");
    expect(await Bun.file(path.join(SKILL_DIRECTORY, "REFERENCE.md")).exists()).toBe(true);
    expect(await Bun.file(path.join(SKILL_DIRECTORY, "RUNTIME.md")).exists()).toBe(true);
  });
});
