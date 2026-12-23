import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, mkdtempDisposable, rm, symlink, writeFile } from "node:fs/promises";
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
        for (const [patterns, expected] of [
          [["**/*.ts"], [".github/ci.ts", "src/.hidden.ts", "src/a.ts"]],
          [["**/*.@(ts|js)"], [".github/ci.ts", "src/.hidden.ts", "src/a.ts"]],
          [["src/!(b).ts"], ["src/.hidden.ts", "src/a.ts"]],
          [["**/*.ts", "!**/@(ci|a).ts"], ["src/.hidden.ts"]],
          [["**/.env"], []],
          [["**/.@(env|gitignore)"], [".gitignore"]],
          [["build/*.ts"], []],
          [["private/**"], []],
          [["@(private|src)/**"], ["src", "src/.hidden.ts", "src/a.gen.ts", "src/a.ts"]],
          [[".git/**"], []],
          [["build/**"], ["build", "build/out.ts"]],
        ] as const) {
          const result = await search.glob({ patterns: [...patterns] });
          expect(result.error).toBeUndefined();
          expect({ patterns, paths: result.mode === "default" && result.paths }).toEqual({
            patterns,
            paths: [...expected],
          });
        }
      }
    });
  }
});

describe("deny paths whose names look like patterns", () => {
  const denied = ["plain", "[x]", "a[b]c", "[!a]", "{a,b}", "a*b", "**", "q?r", "!not", "#hash"];
  denied.push(
    "back\\slash",
    "end\\",
    "[",
    "{",
    "..dots",
    "two words",
    "end ",
    "end\t",
    "end\u00a0",
    "-v",
  );
  const visible = [
    "x",
    "abc",
    "b",
    "a",
    "aXb",
    "qXr",
    "not",
    "hash",
    "backslash",
    "dots",
    "end",
    "v",
  ];
  visible.push("nested/plain", "nested/[x]");
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(path.join(tmpdir(), "lilac-fs-deny-[names] {a} "));
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  for (const kind of ["directories", "files"]) {
    it(`leaves out exactly the denied ${kind}`, async () => {
      const fileIn = (name: string) => (kind === "files" ? name : `${name}/in/file`);
      for (const name of [...denied, ...visible]) {
        const file = path.join(baseDir, fileIn(name));
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, "needle\n");
      }
      const denyPaths = denied.map((name) => path.join(baseDir, name));
      const expected = visible.map(fileIn).sort();

      for (const fsBackend of backends) {
        const search = new FileSystem(baseDir, { fsBackend, denyPaths });
        const grepped = await search.grep({ pattern: "needle" });
        expect(grepped.error).toBeUndefined();
        expect(grepped.results.map(({ file }) => file.replace("./", "")).sort()).toEqual(expected);

        const globbed = await search.glob({ patterns: ["**/*"] });
        expect(globbed.error).toBeUndefined();
        const paths = globbed.mode === "default" ? globbed.paths : [];
        expect(paths.filter((found) => expected.includes(found)).sort()).toEqual(expected);
        const deniedTops = paths.filter((found) => denied.includes(found.split("/")[0]!));
        expect(deniedTops).toEqual([]);
      }

      const unrestricted = await new FileSystem(baseDir, { denyPaths }).grep({
        pattern: "needle",
        dangerouslyAllow: true,
      });
      expect(unrestricted.results).toHaveLength(denied.length + visible.length);
    });
  }
});

describe("the user's ripgrep configuration", () => {
  const configured = process.env.RIPGREP_CONFIG_PATH;

  afterEach(() => {
    if (configured === undefined) delete process.env.RIPGREP_CONFIG_PATH;
    else process.env.RIPGREP_CONFIG_PATH = configured;
  });

  it("does not bring back files that a search leaves out", async () => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), "lilac-fs-rg-config-"));
    const baseDir = path.join(directory.path, "project");
    const secrets = path.join(directory.path, "secrets");
    await mkdir(baseDir);
    await mkdir(secrets);
    await writeFile(path.join(baseDir, ".gitignore"), ".env\n");
    await writeFile(path.join(baseDir, ".env"), "needle\n");
    await writeFile(path.join(baseDir, "a.txt"), "needle\n");
    await writeFile(path.join(secrets, "key.txt"), "needle\n");
    await symlink(secrets, path.join(baseDir, "link"));
    const config = path.join(directory.path, "ripgreprc");
    await writeFile(config, "--no-ignore\n--follow\n");
    process.env.RIPGREP_CONFIG_PATH = config;

    const result = await new FileSystem(baseDir, { denyPaths: [secrets] }).grep({
      pattern: "needle",
    });

    expect(result.error).toBeUndefined();
    expect(result.results.map(({ file }) => file)).toEqual(["./a.txt"]);
  });
});
