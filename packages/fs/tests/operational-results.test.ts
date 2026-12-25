import { describe, expect, it, spyOn } from "bun:test";
import { existsSync, watch } from "node:fs";
import fs, { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  canonicalizeLocalPathAsFarAsExists,
  decodeRipgrepMatchLine,
  FileSystem,
  ripgrep,
} from "../src";

describe("filesystem operational Results", () => {
  it("fails closed on canonicalization permission errors", async () => {
    for (const code of ["EACCES", "EPERM"] as const) {
      const realpath = spyOn(fs, "realpath").mockRejectedValueOnce(
        Object.assign(new Error(code), { code }),
      );
      try {
        const result = await canonicalizeLocalPathAsFarAsExists("/permission-fixture/child");
        expect(result).toMatchObject({
          status: "error",
          error: { _tag: "FileSystemOperationFailed", code },
        });
      } finally {
        realpath.mockRestore();
      }
    }
  });

  it("stops at a symlink cycle that passes through a missing directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lilac-fs-symlink-cycle-"));
    try {
      await symlink("missing/../cycle", path.join(root, "cycle"));
      const result = await canonicalizeLocalPathAsFarAsExists(path.join(root, "cycle", "file"));
      expect(result).toMatchObject({
        status: "error",
        error: { _tag: "FileSystemOperationFailed", code: "ELOOP" },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("ripgrep output decoding", () => {
  it("decodes a complete match event and ignores non-match events", () => {
    const match = decodeRipgrepMatchLine(
      JSON.stringify({
        type: "match",
        data: {
          path: { text: "src/index.ts" },
          line_number: 2,
          lines: { text: "needle\n" },
          submatches: [{ match: { text: "needle" }, start: 0, end: 6 }],
        },
      }),
    );
    const nonMatch = decodeRipgrepMatchLine(JSON.stringify({ type: "summary", data: {} }));

    expect(match).toMatchObject({
      status: "ok",
      value: { file: "src/index.ts", line: 2, column: 1, text: "needle\n" },
    });
    expect(nonMatch).toMatchObject({ status: "ok", value: null });
  });

  async function withFakePrograms<T>(
    programs: Record<string, string>,
    run: (binDir: string) => Promise<T>,
  ): Promise<T> {
    const binDir = await mkdtemp(path.join(tmpdir(), "lilac-fake-search-"));
    const originalPath = process.env.PATH;
    for (const [name, script] of Object.entries(programs)) {
      await writeFile(path.join(binDir, name), `#!/bin/sh\n${script}\n`);
      await chmod(path.join(binDir, name), 0o755);
    }
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
    try {
      return await run(binDir);
    } finally {
      process.env.PATH = originalPath;
      await rm(binDir, { recursive: true, force: true });
    }
  }

  it("returns a typed error when the ripgrep process emits a malformed line", async () => {
    const result = await withFakePrograms({ rg: "printf 'not-json\\n'" }, (cwd) =>
      ripgrep({ cwd, pattern: "fixture" }),
    );
    expect(result).toMatchObject({ status: "error", error: { _tag: "RipgrepLineMalformed" } });
  });

  it("shows text and names that are not valid UTF-8 with replacement characters", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lilac-ripgrep-bytes-"));
    try {
      await writeFile(path.join(root, "latin1.txt"), Buffer.from("caf\xe9 needle\n", "latin1"));
      const result = await ripgrep({ cwd: root, pattern: "(?-u)caf. needle", regex: true });
      expect(result).toMatchObject({
        status: "ok",
        value: {
          truncated: false,
          matches: [
            { file: "./latin1.txt", text: "caf� needle\n", submatches: [{ match: "caf� needle" }] },
          ],
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    const name = Buffer.from("./caf\xe9.txt", "latin1").toString("base64");
    expect(
      decodeRipgrepMatchLine(
        JSON.stringify({
          type: "match",
          data: { path: { bytes: name }, line_number: 1, lines: { text: "needle\n" } },
        }),
      ),
    ).toMatchObject({ status: "ok", value: { file: "./caf�.txt" } });
  });

  it("leaves out a line whose matches take too much output, and reports it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lilac-ripgrep-long-line-"));
    try {
      await writeFile(path.join(root, "a.txt"), `${"a".repeat(4 * 1024 * 1024)}\nlast a\n`);
      const result = await ripgrep({ cwd: root, pattern: "a" });
      expect(result).toMatchObject({
        status: "ok",
        value: { truncated: true, matches: [{ line: 2, text: "last a\n" }] },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ends the child process when the search is cancelled", async () => {
    const program = `cd "$(dirname "$0")"
trap 'kill $!; touch ended; exit' TERM
sleep 600 >/dev/null &
touch started
wait`;
    await withFakePrograms({ rg: program, fd: program }, async (binDir) => {
      const appears = async (name: string) => {
        const seen = Promise.withResolvers<void>();
        const file = path.join(binDir, name);
        const watcher = watch(binDir, () => existsSync(file) && seen.resolve());
        if (existsSync(file)) seen.resolve();
        await seen.promise;
        watcher.close();
        await rm(file);
      };
      const fileSystem = new FileSystem(binDir, { fsBackend: "node-rg" });
      for (const search of [
        (signal: AbortSignal) => fileSystem.grep({ pattern: "a", signal }),
        (signal: AbortSignal) => fileSystem.glob({ patterns: ["**/*.ts"], signal }),
      ]) {
        const controller = new AbortController();
        const pending = search(controller.signal);
        await appears("started");
        controller.abort();
        expect(await pending).toMatchObject({ error: "The operation was aborted" });
        await appears("ended");
      }
    });
  });
});
