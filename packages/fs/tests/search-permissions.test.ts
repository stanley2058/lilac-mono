import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FileSystem, type FsBackend } from "../src/index";

const backends = ["node-rg", "fff"] satisfies readonly FsBackend[];

describe("search permission handling", () => {
  let baseDir: string;
  let blockedDir: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(tmpdir(), "lilac-fs-perms-"));
    blockedDir = path.join(baseDir, "blocked");

    await mkdir(path.join(baseDir, "ok"), { recursive: true });
    await mkdir(blockedDir, { recursive: true });
    await writeFile(path.join(baseDir, "ok", "package.json"), "{}\n");
    await writeFile(path.join(blockedDir, "package.json"), "{}\n");
    await chmod(blockedDir, 0);
  });

  afterEach(async () => {
    await chmod(blockedDir, 0o700).catch(() => undefined);
    await rm(baseDir, { recursive: true, force: true });
  });

  it("glob skips inaccessible subdirectories", async () => {
    if (process.getuid?.() === 0) return;

    for (const backend of backends) {
      const fsTool = new FileSystem(baseDir, {
        fsBackend: backend,
        fffCacheDir: path.join(baseDir, `.fff-cache-${backend}`),
      });

      const result = await fsTool.glob({ patterns: ["**/package.json"], mode: "default" });

      expect(result.error).toBeUndefined();
      expect(result.mode).toBe("default");
      if (result.mode !== "default") {
        throw new Error("expected default glob result");
      }
      expect(result.paths.map((p) => p.replace(/^\.\//, "")).sort()).toEqual(["ok/package.json"]);
      expect(result.truncated).toBe(false);
      expect(result.effectiveBackend).toBeDefined();
      expect(["node-rg", "node-fs"]).toContain(result.effectiveBackend!);
    }
  });

  it("grep reports the matches it can read beside an inaccessible subdirectory", async () => {
    if (process.getuid?.() === 0) return;

    for (const fsBackend of backends) {
      const result = await new FileSystem(baseDir, { fsBackend }).grep({ pattern: "{}" });

      expect(result.error).toBeUndefined();
      expect(result.results.map((match) => match.file)).toEqual(["./ok/package.json"]);
    }
  });
});

describe("files that a search leaves out", () => {
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(tmpdir(), "lilac-fs-ignored-"));
    const files = {
      ".gitignore": ".env\nbuild/\n*.gen.ts\n",
      ".env": "TOKEN=needle\n",
      ".github/ci.ts": "needle\n",
      "build/out.ts": "needle\n",
      "private/key.ts": "needle\n",
      "src/a.gen.ts": "needle\n",
      "src/a.ts": "needle\n",
      "src/.hidden.ts": "needle\n",
    };
    for (const [name, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(baseDir, name)), { recursive: true });
      await writeFile(path.join(baseDir, name), text);
    }
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  async function addGitDirectory() {
    await mkdir(path.join(baseDir, ".git"));
    await writeFile(path.join(baseDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(baseDir, ".git", "needle.ts"), "needle\n");
  }

  function searches() {
    const denyPaths = [path.join(baseDir, "private")];
    return backends.map((fsBackend) => new FileSystem(baseDir, { fsBackend, denyPaths }));
  }

  for (const place of ["in a repository", "outside of a repository"]) {
    it(`grep finds hidden files, but no ignored, denied, or .git file ${place}`, async () => {
      if (place === "in a repository") await addGitDirectory();

      for (const search of searches()) {
        const visible = ["./.github/ci.ts", "./src/.hidden.ts", "./src/a.ts"];
        for (const [fileExtensions, expected] of [
          [undefined, visible],
          [["ts"], visible],
          [["env"], []],
          [["gen.ts"], []],
        ] as const) {
          const result = await search.grep({
            pattern: "needle",
            fileExtensions: fileExtensions && [...fileExtensions],
          });
          expect(result.error).toBeUndefined();
          expect(result.results.map((match) => match.file)).toEqual([...expected]);
        }
      }
    });

    it(`glob finds hidden files, but no ignored, denied, or .git file ${place}`, async () => {
      if (place === "in a repository") await addGitDirectory();

      for (const search of searches()) {
        for (const [pattern, expected] of [
          ["**/*.ts", [".github/ci.ts", "src/.hidden.ts", "src/a.ts"]],
          ["**/.env", []],
          ["build/*.ts", []],
          ["private/**", []],
          [".git/**", []],
          ["build/**", ["build", "build/out.ts"]],
        ] as const) {
          const result = await search.glob({ patterns: [pattern] });
          expect(result.error).toBeUndefined();
          expect({ pattern, paths: result.mode === "default" && result.paths }).toEqual({
            pattern,
            paths: [...expected],
          });
        }
      }
    });
  }
});
