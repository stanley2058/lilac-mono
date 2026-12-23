import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { FileSystem } from "../src";

let root = "";
let socketServer: Server;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "lilac-special-files-"));
  const made = Bun.spawnSync(["mkfifo", path.join(root, "pipe")]);
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  socketServer = createServer();
  await new Promise<void>((resolve) => socketServer.listen(path.join(root, "socket"), resolve));
});

afterAll(async () => {
  await new Promise((resolve) => socketServer.close(resolve));
  await rm(root, { recursive: true, force: true });
});

type Outcome = { success: boolean; error?: { message: string } };

const operations: Record<string, (fs: FileSystem, file: string) => Promise<Outcome>> = {
  "reads a line window": (fs, file) => fs.readFile({ path: file }),
  "reads from an offset": (fs, file) =>
    fs.readFile({ path: file, start: { type: "offset", offset: 1 } }),
  "reads all bytes": (fs, file) => fs.readFileBytes({ path: file }),
  "reads limited bytes": (fs, file) => fs.readFileBytes({ path: file, maxBytes: 100 }),
  "reads a byte prefix": (fs, file) => fs.readFileBytes({ path: file, prefixBytes: 4 }),
  "edits a snippet": (fs, file) =>
    fs.editFile({
      path: file,
      edits: [{ type: "replace_snippet", target: "a", newText: "b" }],
      expectedHash: "0".repeat(64),
    }),
  "edits by anchor": (fs, file) =>
    fs.hashlineEditFile({
      path: file,
      edits: [{ op: "append", pos: "1#ZZ", lines: ["b"] }],
      expectedHash: "0".repeat(64),
    }),
  "overwrites a file": (fs, file) => fs.writeFile({ path: file, content: "text", overwrite: true }),
};

describe("files that are not regular", () => {
  for (const [name, run] of Object.entries(operations)) {
    for (const file of ["pipe", "socket", "/dev/zero"]) {
      it(`refuses ${file} when it ${name}`, async () => {
        const result = await run(new FileSystem(root), file);
        expect(result).toMatchObject({
          success: false,
          error: { message: expect.stringContaining("EFTYPE: not a regular file, open '") },
        });
      });
    }

    it(`keeps the system's error for a directory when it ${name}`, async () => {
      const result = await run(new FileSystem(root), ".");
      expect(result).toMatchObject({
        success: false,
        error: { message: "EISDIR: illegal operation on a directory, read" },
      });
    });
  }
});
