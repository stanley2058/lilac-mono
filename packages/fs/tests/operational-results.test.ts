import { describe, expect, it, spyOn } from "bun:test";
import { chmod, mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  RunnerConnection,
  RunnerFailure,
  RUNNER_INTERNAL_ERROR,
} from "@stanley2058/lilac-remote-runner";
import { Result } from "better-result";

import { FileSystem } from "../src";

const temporaryRoot = () => mkdtempDisposable(path.join(tmpdir(), "lilac-fs-operational-"));

describe("paths that cannot be resolved", () => {
  it("refuses to write when a parent directory cannot be read", async () => {
    if (process.getuid?.() === 0) return;
    await using root = await temporaryRoot();
    const blocked = path.join(root.path, "blocked");
    await mkdir(blocked);
    await chmod(blocked, 0);
    try {
      const written = await new FileSystem(root.path, {
        denyPaths: [path.join(root.path, "denied")],
      }).writeFile({ path: "blocked/child", content: "text" });
      expect(written).toMatchObject({ success: false, error: { code: "PERMISSION" } });
    } finally {
      await chmod(blocked, 0o700);
    }
  });

  it("stops at a symlink cycle that passes through a missing directory", async () => {
    await using root = await temporaryRoot();
    await symlink("missing/../cycle", path.join(root.path, "cycle"));
    const written = await new FileSystem(root.path).writeFile({
      path: "cycle/file",
      content: "text",
    });
    expect(written).toMatchObject({
      success: false,
      error: { message: expect.stringContaining("ELOOP") },
    });
  });
});

describe("search results", () => {
  it("shows text and names that are not valid UTF-8 with replacement characters", async () => {
    await using root = await temporaryRoot();
    const text = Buffer.from("caf\xe9 needle\n", "latin1");
    await writeFile(path.join(root.path, "a.txt"), text);
    if (process.platform === "linux")
      await writeFile(Buffer.from(`${root.path}/caf\xe9.txt`, "latin1"), text);

    const found = await new FileSystem(root.path).grep({
      pattern: "(?-u)caf. needle",
      regex: true,
      mode: "detailed",
    });

    const line = { text: "caf� needle\n", submatches: [{ match: "caf� needle" }] };
    const files = process.platform === "linux" ? ["./a.txt", "./caf�.txt"] : ["./a.txt"];
    expect(found).toMatchObject({
      truncated: false,
      results: files.map((file) => ({ file, ...line })),
    });
  });

  it("leaves out a line whose matches take too much output, and reports it", async () => {
    await using root = await temporaryRoot();
    await writeFile(path.join(root.path, "a.txt"), `${"a".repeat(4 * 1024 * 1024)}\nlast a\n`);
    const found = await new FileSystem(root.path).grep({ pattern: "a" });
    expect(found).toMatchObject({ truncated: true, results: [{ line: 2, text: "last a\n" }] });
  });

  it("reports a search that the caller cancels", async () => {
    await using root = await temporaryRoot();
    const fileSystem = new FileSystem(root.path);
    for (const search of [
      (signal: AbortSignal) => fileSystem.grep({ pattern: "a", signal }),
      (signal: AbortSignal) => fileSystem.glob({ patterns: ["**/*.ts"], signal }),
    ]) {
      const controller = new AbortController();
      const pending = search(controller.signal);
      controller.abort();
      expect(await pending).toMatchObject({ error: "The operation was aborted" });
    }
  });
});

describe("a runner that does not answer", () => {
  const failing = (message: string) =>
    new RunnerConnection({
      name: "test",
      connect: async () =>
        Result.err(new RunnerFailure({ phase: "connect", code: "ERUNNER", message })),
    });

  it("gives every operation its own failure result", async () => {
    const fileSystem = new FileSystem("/root", { runner: failing("no route to host") });
    const failed = {
      success: false,
      resolvedPath: "a.txt",
      error: { code: "UNKNOWN", message: "no route to host" },
    } as const;

    expect(await fileSystem.readFile({ path: "a.txt" })).toEqual(failed);
    expect(await fileSystem.readFileBytes({ path: "a.txt" })).toEqual(failed);
    expect(await fileSystem.writeFile({ path: "a.txt", content: "" })).toEqual(failed);
    expect(await fileSystem.editFile({ path: "a.txt", edits: [] })).toEqual(failed);
    expect(await fileSystem.hashlineEditFile({ path: "a.txt", edits: [] })).toEqual(failed);
    expect(await fileSystem.glob({ patterns: ["*"] })).toEqual({
      mode: "default",
      truncated: false,
      paths: [],
      error: "no route to host",
    });
    expect(await fileSystem.grep({ pattern: "a" })).toEqual({
      mode: "default",
      truncated: false,
      results: [],
      error: "no route to host",
    });
  });

  it.each([
    { phase: "lost", code: "ECONNLOST" },
    { phase: "reply", code: RUNNER_INTERNAL_ERROR },
  ] as const)("says that a change may have been made after $code", async (end) => {
    const runner = failing("unused");
    const fileSystem = new FileSystem("/root", { runner });
    const lost = new RunnerFailure({ ...end, message: "it broke" });
    using _home = spyOn(runner, "home").mockResolvedValue(Result.ok("/home/user"));
    using _call = spyOn(runner, "call").mockResolvedValue(Result.err(lost));
    const edits = [{ type: "replace_snippet" as const, target: "a", newText: "b" }];
    for (const change of [
      fileSystem.writeFile({ path: "a.txt", content: "b", overwrite: true }),
      fileSystem.editFile({ path: "a.txt", edits }),
    ]) {
      expect(await change).toMatchObject({
        success: false,
        error: {
          code: "UNKNOWN",
          message:
            "The runner failed during the change: it broke. The change may or may not have been made. Read the file again.",
        },
      });
    }
    expect(await fileSystem.readFile({ path: "a.txt" })).toMatchObject({
      success: false,
      error: { message: "it broke" },
    });
  });
});
