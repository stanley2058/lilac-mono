import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FileSystem, type GlobResult } from "../src/index";

function expectDefaultPaths(result: GlobResult, expected: readonly string[]): void {
  expect(result.error).toBeUndefined();
  expect(result.mode).toBe("default");
  if (result.mode !== "default") {
    throw new Error("expected default glob result");
  }
  expect(result.paths.sort()).toEqual([...expected].sort());
}

describe("absolute glob patterns", () => {
  let parentDir: string;
  let baseDir: string;

  beforeEach(async () => {
    parentDir = await mkdtemp(path.join(tmpdir(), "lilac-fs-absolute-glob-"));
    baseDir = path.join(parentDir, "workspace");

    await mkdir(path.join(baseDir, "src"), { recursive: true });
    await writeFile(path.join(baseDir, "root.txt"), "root\n");
    await writeFile(path.join(baseDir, "src", "a.ts"), "export const alpha = 1;\n");
    await writeFile(path.join(baseDir, "src", "b.ts"), "export const beta = 1;\n");
    await writeFile(path.join(parentDir, "outside.ts"), "export const outside = true;\n");
  });

  afterEach(async () => {
    await rm(parentDir, { recursive: true, force: true });
  });

  it("matches absolute patterns under the cwd", async () => {
    const result = await new FileSystem(baseDir).glob({
      patterns: [path.join(baseDir, "*")],
      mode: "default",
    });

    expectDefaultPaths(result, ["root.txt", "src"]);
  });

  it("matches absolute patterns from a parent cwd", async () => {
    const result = await new FileSystem(parentDir).glob({
      patterns: [path.join(baseDir, "src", "*.ts")],
      mode: "default",
    });

    expectDefaultPaths(result, ["workspace/src/a.ts", "workspace/src/b.ts"]);
  });

  it("supports exact absolute file patterns", async () => {
    const result = await new FileSystem(baseDir).glob({
      patterns: [path.join(baseDir, "src", "a.ts")],
      mode: "default",
    });

    expectDefaultPaths(result, ["src/a.ts"]);
  });

  it("supports absolute negated patterns", async () => {
    const result = await new FileSystem(baseDir).glob({
      patterns: [path.join(baseDir, "src", "*.ts"), `!${path.join(baseDir, "src", "b.ts")}`],
      mode: "default",
    });

    expectDefaultPaths(result, ["src/a.ts"]);
  });

  it("does not descend into an excluded pruned search root", async () => {
    const globstarResult = await new FileSystem(baseDir).glob({
      patterns: ["src/**/*.ts", "!src"],
      mode: "default",
    });
    const exactResult = await new FileSystem(baseDir).glob({
      patterns: ["src/a.ts", "!src"],
      mode: "default",
    });

    expectDefaultPaths(globstarResult, []);
    expectDefaultPaths(exactResult, []);
  });

  it("does not escape the cwd for absolute patterns outside the cwd", async () => {
    const result = await new FileSystem(baseDir).glob({
      patterns: [path.join(parentDir, "outside.ts")],
      mode: "default",
    });

    expectDefaultPaths(result, []);
  });

  it("lists matching directories and symlinks", async () => {
    await mkdir(path.join(baseDir, "src", "generated.ts"));
    await symlink(path.join(baseDir, "src", "a.ts"), path.join(baseDir, "src", "alias.ts"));

    const result = await new FileSystem(baseDir).glob({
      patterns: ["**/*.ts"],
      mode: "default",
    });

    expectDefaultPaths(result, ["src/a.ts", "src/alias.ts", "src/b.ts", "src/generated.ts"]);

    const rooted = await new FileSystem(baseDir).glob({
      patterns: ["src/**"],
      mode: "default",
    });
    expect(rooted.mode === "default" && rooted.paths).toContain("src");
  });

  it("skips a broken symlink in detailed results", async () => {
    await symlink(path.join(baseDir, "missing.ts"), path.join(baseDir, "broken.ts"));

    const defaults = await new FileSystem(baseDir).glob({
      patterns: ["**/*.ts"],
      mode: "default",
    });
    expect(defaults.mode === "default" && defaults.paths).toContain("broken.ts");

    const detailed = await new FileSystem(baseDir).glob({
      patterns: ["**/*.ts"],
      mode: "detailed",
    });
    expect(detailed.error).toBeUndefined();
    expect(
      detailed.mode === "detailed" && detailed.entries.map((entry) => entry.path),
    ).not.toContain("broken.ts");
  });

  it("lets a trailing wildcard match nothing", async () => {
    await mkdir(path.join(baseDir, "src", "a"));
    await mkdir(path.join(baseDir, "src", "b"));

    const cases = [
      { pattern: "src/*/**", expected: ["src/a", "src/a.ts", "src/b", "src/b.ts"] },
      { pattern: "**/a/**", expected: ["src/a"] },
      { pattern: "src/", expected: ["src"] },
      { pattern: "*/", expected: ["root.txt", "src"] },
      {
        pattern: "**/",
        expected: ["root.txt", "src", "src/a", "src/a.ts", "src/b", "src/b.ts"],
      },
      {
        pattern: "src/**/",
        expected: ["src", "src/a", "src/a.ts", "src/b", "src/b.ts"],
      },
    ];
    for (const { pattern, expected } of cases) {
      const result = await new FileSystem(baseDir).glob({
        patterns: [pattern],
        mode: "default",
      });
      expectDefaultPaths(result, expected);
    }
  });

  it("returns an empty list when nothing matches", async () => {
    const result = await new FileSystem(baseDir).glob({
      patterns: ["**/*.missing"],
      mode: "default",
    });

    expectDefaultPaths(result, []);
  });

  it("matches names that start with a dot", async () => {
    await mkdir(path.join(baseDir, "src", ".cache"));
    for (const name of [".env", ".hidden.ts", "src/.cache/x"])
      await writeFile(path.join(baseDir, name), "");

    for (const [pattern, expected] of [
      ["*", [".env", ".hidden.ts", "root.txt", "src"]],
      ["*.ts", [".hidden.ts"]],
      ["**/.*", [".env", ".hidden.ts", "src/.cache"]],
      ["src/.cache/**", ["src/.cache", "src/.cache/x"]],
    ] as const) {
      const result = await new FileSystem(baseDir).glob({ patterns: [pattern], mode: "default" });
      expectDefaultPaths(result, [...expected]);
    }
  });

  it("lists a new file at once, and no longer lists it once it is gone", async () => {
    const fileSystem = new FileSystem(baseDir);
    const stalePath = path.join(baseDir, "stale.ts");
    await writeFile(stalePath, "export {};\n");
    expectDefaultPaths(await fileSystem.glob({ patterns: ["**/*.ts"], mode: "default" }), [
      "src/a.ts",
      "src/b.ts",
      "stale.ts",
    ]);

    await unlink(stalePath);
    const defaults = await fileSystem.glob({ patterns: ["**/*.ts"], mode: "default" });
    expectDefaultPaths(defaults, ["src/a.ts", "src/b.ts"]);

    const detailed = await fileSystem.glob({ patterns: ["**/*.ts"], mode: "detailed" });
    expect(detailed.error).toBeUndefined();
    if (detailed.mode !== "detailed") throw new Error("expected detailed glob result");
    expect(detailed.entries.map((entry) => entry.path).sort()).toEqual(["src/a.ts", "src/b.ts"]);
  });
});
