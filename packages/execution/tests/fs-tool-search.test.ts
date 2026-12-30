import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createReadFileInputSchema } from "@stanley2058/lilac-coding-tools/schemas";
import { fsTool } from "../src/fs/fs";
import { resolveExecuteResult } from "./resolve-execute-result";

function toolOptions(toolCallId: string) {
  return { toolCallId, messages: [], context: {} };
}

describe("fs tool search wrappers", () => {
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(tmpdir(), "lilac-fs-tool-search-"));
    await mkdir(path.join(baseDir, "src"), { recursive: true });
    await writeFile(path.join(baseDir, "src", "a.ts"), "export const alpha = 1;\n");
    await writeFile(path.join(baseDir, "src", "b.ts"), "export const beta = alpha;\n");
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it("exposes edit only when enabled", async () => {
    const defaultTools = fsTool(baseDir);
    const editEnabledTools = fsTool(baseDir, { includeEditFile: true });

    expect("edit" in defaultTools).toBe(false);
    expect("edit" in editEnabledTools).toBe(true);
  });

  it("projects structured search failures as errors", async () => {
    const tools = fsTool(baseDir);
    const grepOutput = {
      mode: "default" as const,
      truncated: false,
      results: [],
      error: "grep failed",
    };
    expect(
      await tools.grep.toModelOutput!({
        toolCallId: "grep-failure",
        input: { pattern: "needle" },
        output: grepOutput,
      }),
    ).toEqual({ type: "error-json", value: grepOutput });
  });

  it("applies a serialized-size backstop without creating artifacts", async () => {
    await writeFile(path.join(baseDir, "src", "huge.ts"), `${"match ".repeat(2000)}\n`);
    const tools = fsTool(baseDir, { maxOutputBytes: 512 });
    const out = await resolveExecuteResult(
      tools.grep.execute!({ pattern: "match", maxResults: 10 }, toolOptions("size-limit")),
    );

    expect(out.truncated).toBe(true);
    expect(out.truncationHint).toContain("Narrow the query");
    expect(Buffer.byteLength(JSON.stringify(out), "utf8")).toBeLessThanOrEqual(512);
  });

  it("bounds search errors without discarding their meaning", async () => {
    const tools = fsTool(baseDir, { maxOutputBytes: 64 });
    const out = await resolveExecuteResult(
      tools.grep.execute!({ pattern: "[", regex: true }, toolOptions("tiny-error")),
    );

    expect(out.truncated).toBe(true);
    expect(out.error).toBeDefined();
    expect(out.error).toContain("rg");
    expect(out.results).toEqual([]);
    expect(out.truncationHint).toContain("Narrow the query");
    expect(out.truncationHint).toContain("read");
    expect(Buffer.byteLength(JSON.stringify(out), "utf8")).toBeGreaterThan(64);
    expect(Buffer.byteLength(JSON.stringify(out), "utf8")).toBeLessThanOrEqual(512);
  });

  it("caps read pages at 40 KiB characters", () => {
    const readFileInputSchema = createReadFileInputSchema();
    expect(readFileInputSchema.safeParse({ path: "a.txt", maxCharacters: 40 * 1024 }).success).toBe(
      true,
    );
    expect(
      readFileInputSchema.safeParse({ path: "tool-result://result", maxCharacters: 40 * 1024 + 1 })
        .success,
    ).toBe(false);
    expect(
      readFileInputSchema.safeParse({
        path: "a.txt",
        start: { type: "line", line: 2, column: 3 },
      }).success,
    ).toBe(true);
    expect(
      readFileInputSchema.safeParse({
        path: "tool-result://result",
        start: { type: "offset", offset: 4 },
      }).success,
    ).toBe(true);
    expect(
      readFileInputSchema.safeParse({ path: "a.txt", start: { type: "line", line: 0 } }).success,
    ).toBe(false);
  });

  it("read infers the start type from line or offset", () => {
    const readFileInputSchema = createReadFileInputSchema();
    const parseStart = (start: unknown) =>
      readFileInputSchema.safeParse({ path: "a.txt", start }).data?.start;

    expect(parseStart({ line: 68 })).toEqual({ type: "line", line: 68 });
    expect(parseStart({ line: 2, column: 3 })).toEqual({ type: "line", line: 2, column: 3 });
    expect(parseStart({ offset: 4 })).toEqual({ type: "offset", offset: 4 });
    expect(parseStart({ line: 2, offset: 4 })).toBeUndefined();
    expect(parseStart({ column: 3 })).toBeUndefined();
    expect(readFileInputSchema.safeParse({ path: "a.txt" }).success).toBe(true);
  });

  it("grep defaults to structured default output", async () => {
    const tools = fsTool(baseDir);

    const out = await resolveExecuteResult(
      tools.grep.execute!(
        {
          pattern: "alpha",
          fileExtensions: ["ts"],
          maxResults: 2,
        },
        toolOptions("g3"),
      ),
    );

    expect(out.mode).toBe("default");
    expect(out.error).toBeUndefined();
    if (out.mode !== "default") {
      throw new Error("expected default grep output");
    }
    const lines = out.results
      .map(
        (r: { file: string; line: number; text: string }) =>
          `${r.file.replace(/^\.\//, "")}:${r.line}: ${r.text}`,
      )
      .sort();
    expect(lines.length).toBe(2);
    expect(lines[0]?.startsWith("src/a.ts:1:")).toBe(true);
    expect(lines[1]?.startsWith("src/b.ts:1:")).toBe(true);
    expect(out.truncated).toBe(false);
  });

  it("grep returns metadata in detailed mode", async () => {
    const tools = fsTool(baseDir);

    const out = await resolveExecuteResult(
      tools.grep.execute!(
        {
          pattern: "alpha",
          fileExtensions: ["ts"],
          mode: "detailed",
        },
        toolOptions("g4"),
      ),
    );

    expect(out.mode).toBe("detailed");
    expect(out.error).toBeUndefined();
    if (out.mode !== "detailed") {
      throw new Error("expected detailed grep output");
    }
    const files = out.results.map((r: { file: string }) => r.file.replace(/^\.\//, "")).sort();
    expect(files).toEqual(["src/a.ts", "src/b.ts"]);
    expect(out.results.every((r: { column: number }) => typeof r.column === "number")).toBe(true);
  });

  it("grep returns hashline output when enabled", async () => {
    const tools = fsTool(baseDir, { experimentalHashlineEdit: true });

    const out = await resolveExecuteResult(
      tools.grep.execute!(
        {
          pattern: "alpha",
          fileExtensions: ["ts"],
          mode: "hashline",
        },
        toolOptions("g4b"),
      ),
    );

    expect(out.mode).toBe("hashline");
    if (out.mode !== "hashline") {
      throw new Error("expected hashline grep output");
    }
    expect(out.results.length).toBe(2);
    expect(out.results[0]?.text).toMatch(/^1#[0-9a-f]{4}:/);
  });

  it("grep enforces global maxResults", async () => {
    const tools = fsTool(baseDir);
    await writeFile(
      path.join(baseDir, "src", "many.ts"),
      [
        "const alpha1 = alpha;",
        "const alpha2 = alpha;",
        "const alpha3 = alpha;",
        "const alpha4 = alpha;",
        "const alpha5 = alpha;",
      ].join("\n") + "\n",
    );

    const detailed = await resolveExecuteResult(
      tools.grep.execute!(
        {
          pattern: "alpha",
          fileExtensions: ["ts"],
          mode: "detailed",
          maxResults: 3,
        },
        toolOptions("g5"),
      ),
    );

    expect(detailed.mode).toBe("detailed");
    if (detailed.mode !== "detailed") {
      throw new Error("expected detailed grep output");
    }
    expect(detailed.results.length).toBe(3);
    expect(detailed.truncated).toBe(true);

    const defaults = await resolveExecuteResult(
      tools.grep.execute!(
        {
          pattern: "alpha",
          fileExtensions: ["ts"],
          maxResults: 2,
        },
        toolOptions("g6"),
      ),
    );

    expect(defaults.mode).toBe("default");
    if (defaults.mode !== "default") {
      throw new Error("expected default grep output");
    }
    expect(defaults.results.length).toBe(2);
    expect(defaults.truncated).toBe(true);
  });

  it("grep preserves multi-extension matching", async () => {
    const tools = fsTool(baseDir);
    await writeFile(path.join(baseDir, "src", "component.tsx"), "export const alphaView = true;\n");

    const out = await resolveExecuteResult(
      tools.grep.execute!(
        {
          pattern: "alpha",
          fileExtensions: ["ts", "tsx"],
          mode: "detailed",
          maxResults: 10,
        },
        toolOptions("grep-exts"),
      ),
    );

    expect(out.mode).toBe("detailed");
    if (out.mode !== "detailed") {
      throw new Error("expected detailed grep output");
    }
    const files = out.results.map((result) => result.file.replace(/^\.\//, "")).sort();
    expect(files).toContain("src/a.ts");
    expect(files).toContain("src/b.ts");
    expect(files).toContain("src/component.tsx");
  });

  it("grep preserves case-sensitive literal matching", async () => {
    const tools = fsTool(baseDir);
    await writeFile(path.join(baseDir, "src", "upper.ts"), "export const Alpha = 1;\n");

    const out = await resolveExecuteResult(
      tools.grep.execute!(
        {
          pattern: "alpha",
          fileExtensions: ["ts"],
          mode: "detailed",
          maxResults: 10,
        },
        toolOptions("grep-case"),
      ),
    );

    expect(out.mode).toBe("detailed");
    if (out.mode !== "detailed") {
      throw new Error("expected detailed grep output");
    }
    const files = out.results.map((result) => result.file.replace(/^\.\//, "")).sort();
    expect(files).toContain("src/a.ts");
    expect(files).toContain("src/b.ts");
    expect(files).not.toContain("src/upper.ts");
  });

  it("grep preserves invalid regex errors", async () => {
    const tools = fsTool(baseDir);

    const out = await resolveExecuteResult(
      tools.grep.execute!(
        {
          pattern: "[",
          regex: true,
          mode: "default",
        },
        toolOptions("grep-bad-regex"),
      ),
    );

    expect(out.mode).toBe("default");
    expect(out.error).toBeDefined();
    expect(out.results).toEqual([]);
  });
});
