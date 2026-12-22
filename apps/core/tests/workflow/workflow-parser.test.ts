import { describe, expect, it } from "bun:test";
import path from "node:path";

import { sha256, validateWorkflowSourceUnchecked } from "../../src/workflow/workflow-definition";
import { loadWorkflowParser, locateWorkflowCallSites } from "../../src/workflow/workflow-parser";
import {
  compileWorkflowSourceResult,
  parseWorkflowCallSiteManifestUnchecked,
} from "../../src/workflow/workflow-source-compiler";

function workflow(input: { before?: string; description?: string; body?: string } = {}) {
  return `import { defineWorkflow } from "@lilac/workflow";
${input.before ?? ""}
export default defineWorkflow({
  name: "audit",
  description: ${input.description ?? '"Audit"'},
  input: { type: "object", properties: {} },
  resources: { agents: { maxConcurrent: 1, maxTotal: 1 } },
  async run({ agent }) {
    ${input.body ?? 'return agent("Audit", { profile: "explore" });'}
  },
});
`;
}

function validate(source: string) {
  return validateWorkflowSourceUnchecked({ name: "audit", source });
}

describe("workflow parser", () => {
  it.each([
    ["a typedef", "/** @typedef {{ id: string }} Item */"],
    ["a cast", "function limit() { return /** @type {number} */ (3); }"],
    ["a this type", "/** @this {Date} */\nfunction label() { return 1; }"],
    [
      "parameter types",
      "/** @param {string} [id] @returns {string} */\nfunction f(id) { return id; }",
    ],
    ["a malformed type", "/** @type {{ id: } */\nconst ID = 1;"],
  ])("ignores JSDoc with %s", (_name, before) => {
    expect(validate(workflow({ before })).unwrap().metadata.name).toBe("audit");
  });

  it("reports a syntax error as an invalid definition", () => {
    const result = validate(workflow({ body: "return (;" }));
    expect(result.status).toBe("error");
    if (result.status === "ok") return;
    expect(result.error._tag).toBe("WorkflowDefinitionInvalid");
  });

  it.each(["type", "source"])("rejects an import with the '%s' modifier", (modifier) => {
    const source = workflow().replace("import {", `import ${modifier} {`);
    expect(validate(source).status).toBe("error");
  });

  it("returns an error when the library is missing", () => {
    const loaded = loadWorkflowParser("/missing/liblilac_workflow_parser.so");
    expect(loaded.status).toBe("error");
    if (loaded.status === "ok") return;
    expect(loaded.error).toContain("bun run build:workflow-parser");
  });

  it.skipIf(process.platform !== "linux")("works in a small address space", () => {
    const moduleFile = path.join(import.meta.dir, "../../src/workflow/workflow-parser.ts");
    const script = `
      const { parseWorkflowDefinition } = await import(${JSON.stringify(moduleFile)});
      const parsed = parseWorkflowDefinition(${JSON.stringify(workflow())});
      process.exit(parsed.status === "ok" && parsed.value.metadata ? 0 : 1);
    `;
    // Less than the 32 GB that the compiler's default allocator reserves.
    const child = Bun.spawnSync({
      cmd: ["sh", "-c", 'ulimit -v 25165824 && exec "$0" -e "$1"', process.execPath, script],
      stderr: "pipe",
    });
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(0);
  });

  it("returns an error for an empty source", () => {
    expect(validate("").status).toBe("error");
    expect(locateWorkflowCallSites("").status).toBe("error");
  });

  it("keeps an escaped lone surrogate in metadata", () => {
    const validated = validate(workflow({ description: String.raw`"a\ud800b"` })).unwrap();
    expect(validated.metadata.description).toBe("a\ud800b");
  });

  it("derives call-site IDs from string offsets after non-ASCII text", () => {
    const source = workflow({
      before: "// 監査 🌸",
      body: 'const title = "é🌸"; return agent(title, { profile: "explore" });',
    });
    const sourceSha256 = sha256(source);
    const compiled = compileWorkflowSourceResult(source, sourceSha256).unwrap();
    const start = source.indexOf("agent(title");
    const callSiteId = `wfcs:${sha256(`${sourceSha256}:agent:${start}`).slice(0, 32)}`;

    expect(parseWorkflowCallSiteManifestUnchecked(compiled).unwrap()).toEqual([
      { kind: "agent", callSiteId },
    ]);
    expect(compiled).toContain(
      `const title = "é🌸"; return agent("${callSiteId}", title, { profile: "explore" });`,
    );
  });

  it.each([
    ["parentheses", "(", "1", ")"],
    ["arrays", "[", "", "]"],
    ["blocks", "{", "", "}"],
    ["unary operators", "- ", "1", ""],
  ])("survives deeply nested %s", (_name, open, center, close) => {
    const depth = 50_000;
    const source = workflow({ body: open.repeat(depth) + center + close.repeat(depth) });
    expect(validate(source).unwrap().metadata.name).toBe("audit");
    expect(locateWorkflowCallSites(source).unwrap().hostCalls).toEqual([]);
  });
});
