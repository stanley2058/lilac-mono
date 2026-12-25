import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  fuzzySearchInputSchema,
  globInputSchema,
  readFileInputSchema,
} from "@stanley2058/lilac-coding-tools/schemas";
import { fsTool } from "../src/fs/fs";

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    Symbol.asyncIterator in value &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  );
}

async function resolveExecuteResult<T>(value: T | PromiseLike<T> | AsyncIterable<T>): Promise<T> {
  if (isAsyncIterable(value)) {
    let last: T | undefined;
    for await (const chunk of value) {
      last = chunk;
    }
    if (last === undefined) {
      throw new Error("AsyncIterable tool execute produced no values");
    }
    return last;
  }

  return await value;
}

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

  it("caps caller-controlled search accumulation limits", () => {
    expect(globInputSchema.safeParse({ patterns: ["**/*"], maxEntries: 10_001 }).success).toBe(
      false,
    );
    expect(
      globInputSchema.safeParse({ patterns: Array.from({ length: 101 }, () => "**/*") }).success,
    ).toBe(false);
    expect(fuzzySearchInputSchema.safeParse({ query: "file", maxResults: 10_001 }).success).toBe(
      false,
    );
  });

  it("exposes edit only when enabled", async () => {
    const defaultTools = fsTool(baseDir);
    const editEnabledTools = fsTool(baseDir, { includeEditFile: true });

    expect("edit" in defaultTools).toBe(false);
    expect("edit" in editEnabledTools).toBe(true);
  });

  it("glob lists matching paths", async () => {
    const tools = fsTool(baseDir);

    const out = await resolveExecuteResult(
      tools.glob.execute!({ patterns: ["src/**/*.ts"] }, toolOptions("g1")),
    );

    expect(out.mode).toBe("default");
    expect(out.error).toBeUndefined();
    if (out.mode !== "default") {
      throw new Error("expected default glob output");
    }
    expect(out.paths.sort()).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("projects structured search failures as errors", async () => {
    const tools = fsTool(baseDir, { fsBackend: "fff" });
    const globOutput = {
      mode: "default" as const,
      truncated: false,
      paths: [],
      error: "glob failed",
    };
    expect(
      await tools.glob.toModelOutput!({
        toolCallId: "glob-failure",
        input: { patterns: ["**/*"] },
        output: globOutput,
      }),
    ).toEqual({ type: "error-json", value: globOutput });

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

    const fuzzy = tools.fuzzy_search;
    if (!fuzzy) throw new Error("missing fuzzy_search tool");
    const fuzzyOutput = {
      results: [],
      totalMatched: 0,
      totalFiles: 0,
      truncated: false,
      error: "fuzzy failed",
    };
    expect(
      await fuzzy.toModelOutput!({
        toolCallId: "fuzzy-failure",
        input: { query: "file" },
        output: fuzzyOutput,
      }),
    ).toEqual({ type: "error-json", value: fuzzyOutput });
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
    expect(JSON.stringify(out)).not.toContain("tool-result://");
  });

  it("bounds search errors without discarding their meaning", async () => {
    const tools = fsTool(baseDir, { fsBackend: "fff", maxOutputBytes: 64 });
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

  it("truncates bounded search strings without splitting Unicode characters", async () => {
    const unicodeName = `${"😀".repeat(50)}.txt`;
    await writeFile(path.join(baseDir, "src", unicodeName), "unicode\n");
    const tools = fsTool(baseDir, { maxOutputBytes: 255 });
    const out = await resolveExecuteResult(
      tools.glob.execute!({ patterns: ["src/*.txt"] }, toolOptions("unicode-limit")),
    );

    expect(out.mode).toBe("default");
    if (out.mode !== "default") throw new Error("expected default glob output");
    expect(out.paths).toHaveLength(1);
    expect(out.paths[0]).toContain("[truncated]");
    expect(out.paths[0]).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(Buffer.byteLength(JSON.stringify(out), "utf8")).toBeLessThanOrEqual(255);
  });

  it("caps read pages at 40 KiB characters", () => {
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

  it("glob returns metadata in detailed mode", async () => {
    const tools = fsTool(baseDir);

    const out = await resolveExecuteResult(
      tools.glob.execute!(
        {
          patterns: ["src/**/*.ts"],
          mode: "detailed",
        },
        toolOptions("g2"),
      ),
    );

    expect(out.mode).toBe("detailed");
    expect(out.error).toBeUndefined();
    if (out.mode !== "detailed") {
      throw new Error("expected detailed glob output");
    }
    const paths = out.entries.map((e: { path: string }) => e.path).sort();
    expect(paths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(out.entries.every((e: { size: number }) => typeof e.size === "number")).toBe(true);
  });

  it("glob applies negate patterns and dedupes overlapping includes", async () => {
    const tools = fsTool(baseDir);
    await mkdir(path.join(baseDir, "node_modules", "dep"), { recursive: true });
    await writeFile(
      path.join(baseDir, "node_modules", "dep", "ignored.ts"),
      "export const ignored = true;\n",
    );

    const out = await resolveExecuteResult(
      tools.glob.execute!(
        {
          patterns: ["**/*.ts", "src/**/*.ts", "!**/node_modules/**"],
        },
        toolOptions("g2b"),
      ),
    );

    expect(out.mode).toBe("default");
    if (out.mode !== "default") {
      throw new Error("expected default glob output");
    }

    const sorted = out.paths.sort();
    expect(sorted).toEqual(["src/a.ts", "src/b.ts"]);

    const outShallowNegate = await resolveExecuteResult(
      tools.glob.execute!(
        {
          patterns: ["**/*.ts", "!node_modules/**"],
        },
        toolOptions("g2c"),
      ),
    );

    expect(outShallowNegate.mode).toBe("default");
    if (outShallowNegate.mode !== "default") {
      throw new Error("expected default glob output");
    }
    expect(outShallowNegate.paths.sort()).toEqual(["src/a.ts", "src/b.ts"]);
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

  it("supports the fff backend for local glob and grep", async () => {
    const tools = fsTool(baseDir, { fsBackend: "fff" });

    const globOut = await resolveExecuteResult(
      tools.glob.execute!({ patterns: ["src/**/*.ts"] }, toolOptions("fff-glob")),
    );

    expect(globOut.mode).toBe("default");
    expect(globOut.error).toBeUndefined();
    if (globOut.mode !== "default") {
      throw new Error("expected default glob output");
    }
    expect(globOut.paths.sort()).toEqual(["src/a.ts", "src/b.ts"]);

    const grepOut = await resolveExecuteResult(
      tools.grep.execute!(
        {
          pattern: "alpha",
          fileExtensions: ["ts"],
          mode: "detailed",
        },
        toolOptions("fff-grep"),
      ),
    );

    expect(grepOut.mode).toBe("detailed");
    expect(grepOut.error).toBeUndefined();
    if (grepOut.mode !== "detailed") {
      throw new Error("expected detailed grep output");
    }

    const files = grepOut.results.map((r: { file: string }) => r.file.replace(/^\.\//, "")).sort();
    expect(files).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("fff backend preserves glob exclusions when early matches are excluded", async () => {
    const tools = fsTool(baseDir, { fsBackend: "fff" });
    await mkdir(path.join(baseDir, "aaa"), { recursive: true });
    await mkdir(path.join(baseDir, "zzz"), { recursive: true });
    for (let i = 0; i < 10; i++) {
      await writeFile(path.join(baseDir, "aaa", `${i}.ts`), "export const excluded = true;\n");
    }
    await writeFile(path.join(baseDir, "zzz", "keep.ts"), "export const kept = true;\n");

    const out = await resolveExecuteResult(
      tools.glob.execute!(
        {
          patterns: ["**/*.ts", "!aaa/**"],
          maxEntries: 1,
        },
        toolOptions("fff-glob-exclude"),
      ),
    );

    expect(out.mode).toBe("default");
    if (out.mode !== "default") {
      throw new Error("expected default glob output");
    }
    expect(out.paths.length).toBe(1);
    expect(out.paths[0]?.startsWith("aaa/")).toBe(false);
  });

  it("fff backend preserves explicit node_modules glob results", async () => {
    const tools = fsTool(baseDir, { fsBackend: "fff" });
    await mkdir(path.join(baseDir, "node_modules", "pkg"), { recursive: true });
    await writeFile(
      path.join(baseDir, "node_modules", "pkg", "types.ts"),
      "export type T = string;\n",
    );

    const out = await resolveExecuteResult(
      tools.glob.execute!(
        {
          patterns: ["node_modules/**/*.ts"],
        },
        toolOptions("fff-glob-node-modules"),
      ),
    );

    expect(out.mode).toBe("default");
    if (out.mode !== "default") {
      throw new Error("expected default glob output");
    }
    expect(out.paths).toEqual(["node_modules/pkg/types.ts"]);
  });

  it("fff backend preserves directory-capable glob results", async () => {
    const tools = fsTool(baseDir, { fsBackend: "fff" });
    await mkdir(path.join(baseDir, "src", "nested"), { recursive: true });
    await writeFile(path.join(baseDir, "src", "nested", "c.ts"), "export const gamma = 1;\n");

    const out = await resolveExecuteResult(
      tools.glob.execute!(
        {
          patterns: ["src/**"],
          mode: "detailed",
          maxEntries: 20,
        },
        toolOptions("fff-glob-dir"),
      ),
    );

    expect(out.mode).toBe("detailed");
    if (out.mode !== "detailed") {
      throw new Error("expected detailed glob output");
    }
    expect(
      out.entries.some((entry) => entry.path === "src/nested" && entry.type === "directory"),
    ).toBe(true);
  });

  it("fff backend preserves multi-extension grep behavior", async () => {
    const tools = fsTool(baseDir, { fsBackend: "fff" });
    await writeFile(path.join(baseDir, "src", "component.tsx"), "export const alphaView = true;\n");

    const out = await resolveExecuteResult(
      tools.grep.execute!(
        {
          pattern: "alpha",
          fileExtensions: ["ts", "tsx"],
          mode: "detailed",
          maxResults: 10,
        },
        toolOptions("fff-grep-exts"),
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

  it("fff backend preserves case-sensitive literal grep behavior", async () => {
    const tools = fsTool(baseDir, { fsBackend: "fff" });
    await writeFile(path.join(baseDir, "src", "upper.ts"), "export const Alpha = 1;\n");

    const out = await resolveExecuteResult(
      tools.grep.execute!(
        {
          pattern: "alpha",
          fileExtensions: ["ts"],
          mode: "detailed",
          maxResults: 10,
        },
        toolOptions("fff-grep-case"),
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

  it("fff backend preserves invalid regex errors", async () => {
    const tools = fsTool(baseDir, { fsBackend: "fff" });

    const out = await resolveExecuteResult(
      tools.grep.execute!(
        {
          pattern: "[",
          regex: true,
          mode: "default",
        },
        toolOptions("fff-grep-bad-regex"),
      ),
    );

    expect(out.mode).toBe("default");
    expect(out.error).toBeDefined();
    expect(out.results).toEqual([]);
  });

  it("exposes fuzzy_search only for the fff backend", async () => {
    const defaultTools = fsTool(baseDir);
    expect("fuzzy_search" in defaultTools).toBe(false);

    const fffTools = fsTool(baseDir, { fsBackend: "fff" }) as Record<string, unknown>;
    expect("fuzzy_search" in fffTools).toBe(true);

    const fuzzySearch = fffTools["fuzzy_search"] as {
      execute?: (input: unknown, options: ReturnType<typeof toolOptions>) => unknown;
    };
    if (!fuzzySearch.execute) {
      throw new Error("expected fuzzy_search execute");
    }

    const out = await resolveExecuteResult(
      fuzzySearch.execute({ query: "src/a.ts", maxResults: 5 }, toolOptions("fuzzy-1")),
    );

    expect(out).toMatchObject({
      truncated: false,
    });
    const result = out as { results: { path: string }[]; error?: string };
    expect(result.error).toBeUndefined();
    expect(Array.isArray(result.results)).toBe(true);
  });

  it("falls back to fzf when a denied descendant prevents FFF indexing", async () => {
    const deniedDir = path.join(baseDir, "denied");
    await mkdir(deniedDir);
    await writeFile(path.join(deniedDir, "denied-target.ts"), "denied\n");
    await writeFile(path.join(baseDir, "src", "allowed-target.ts"), "allowed\n");
    const tools = fsTool(baseDir, { fsBackend: "fff", denyPaths: [deniedDir] });
    const fuzzySearch = tools.fuzzy_search;
    if (!fuzzySearch?.execute) throw new Error("expected fuzzy_search execute");

    const out = await resolveExecuteResult(
      fuzzySearch.execute({ query: "target", maxResults: 10 }, toolOptions("fuzzy-fallback")),
    );

    expect(out.error).toBeUndefined();
    expect(out.results.map((entry) => entry.path)).toEqual(["src/allowed-target.ts"]);
  });
});
