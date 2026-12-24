import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { env } from "@stanley2058/lilac-utils";

import { createMcpBinaryResultMaterializer } from "../../src/mcp/binary-result-materializer";
import {
  claimMcpFilesDirectory,
  claimPrivateDirectory,
  mcpRequestDigest,
  removeToolTemporaryFiles,
  sweepMcpFiles,
  toolTemporaryDirectory,
} from "@stanley2058/lilac-utils/core-temporary-files";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("temporary files of Core", () => {
  let scratch: string;
  let dataDir: string;

  beforeEach(async () => {
    scratch = await fs.mkdtemp(path.join(tmpdir(), "core-temporary-files-"));
    dataDir = path.join(scratch, "data");
  });

  afterEach(async () => {
    for (const owner of [dataDir, `${dataDir}-other`]) {
      const root = path.dirname(await toolTemporaryDirectory(owner));
      await fs.rm(root, { recursive: true, force: true });
    }
    await fs.rm(scratch, { recursive: true, force: true });
  });

  async function mcpDirectory(owner = dataDir): Promise<string> {
    const claimed = await claimMcpFilesDirectory(owner);
    return claimed.match({
      ok: (directory) => directory,
      err: (error) => {
        throw error;
      },
    });
  }

  /** The files of one call, all last used at `usedAt`. */
  async function writeMcpFile(requestId: string, usedAt: number, owner = dataDir): Promise<string> {
    const request = path.join(
      await mcpDirectory(owner),
      `req-${mcpRequestDigest(requestId).slice(0, 6)}`,
    );
    const call = path.join(request, "call-123456");
    const file = path.join(call, "0.png");
    await fs.mkdir(call, { recursive: true });
    await fs.writeFile(file, "image");
    for (const target of [file, call, request]) await setTimes(target, usedAt);
    return file;
  }

  function setTimes(target: string, at: number): Promise<void> {
    return fs.utimes(target, at / 1000, at / 1000);
  }

  function exists(target: string): Promise<boolean> {
    return fs.lstat(target).then(
      () => true,
      () => false,
    );
  }

  async function readUntil(file: string, noted: (stat: Stats) => boolean): Promise<void> {
    const deadline = Date.now() + 1_000;
    while (!noted(await fs.stat(file))) {
      if (Date.now() > deadline) throw new Error("the system did not note the read");
      await fs.readFile(file);
    }
  }

  describe("files of MCP tools", () => {
    test("go one day after their last use", async () => {
      const now = Date.now();
      const old = await writeMcpFile("old", now - DAY - HOUR);
      const recent = await writeMcpFile("recent", now - DAY + HOUR);

      await sweepMcpFiles({ runningRequestIds: [], dataDir, now });

      expect(await exists(path.dirname(path.dirname(old)))).toBe(false);
      expect(await fs.readFile(recent, "utf8")).toBe("image");
    });

    test("stay while their request runs, and for one day after it", async () => {
      const now = Date.now();
      const file = await writeMcpFile("running", now - 5 * DAY);

      await sweepMcpFiles({ runningRequestIds: ["running"], dataDir, now });
      expect(await exists(file)).toBe(true);

      await sweepMcpFiles({ runningRequestIds: [], dataDir, now: now + DAY - HOUR });
      expect(await exists(file)).toBe(true);

      await sweepMcpFiles({ runningRequestIds: [], dataDir, now: now + DAY + HOUR });
      expect(await exists(file)).toBe(false);
    });

    test("stay for one day after they are read", async () => {
      const now = Date.now();
      const file = await writeMcpFile("read", now - 5 * DAY);
      await fs.utimes(file, now / 1000, (now - 5 * DAY) / 1000);

      await sweepMcpFiles({ runningRequestIds: [], dataDir, now: now + DAY - HOUR });
      expect(await exists(file)).toBe(true);

      await sweepMcpFiles({ runningRequestIds: [], dataDir, now: now + DAY + HOUR });
      expect(await exists(file)).toBe(false);
    });

    test("let the system note another read after each sweep", async () => {
      const file = await writeMcpFile("read-twice", Date.now() - HOUR);
      const written = await fs.stat(file);
      await fs.readFile(file);
      const notesReads = (await fs.stat(file)).atimeMs > written.atimeMs;
      if (!notesReads) return;
      await readUntil(file, ({ atimeMs, ctimeMs }) => atimeMs > ctimeMs);
      const { atimeMs: firstRead } = await fs.stat(file);

      await sweepMcpFiles({ runningRequestIds: [], dataDir });

      expect((await fs.stat(file)).atimeMs).toBeCloseTo(firstRead, -1);
      await readUntil(file, ({ atimeMs }) => atimeMs > firstRead);
    });

    test("are found where the materializer writes them", async () => {
      const materializer = createMcpBinaryResultMaterializer({ requestId: "materialized" });
      await materializer.project({
        toolCallId: "call",
        modelOutput: { type: "content", value: [] },
        output: {
          content: [
            { type: "image", data: Buffer.from("image").toString("base64"), mimeType: "image/png" },
          ],
        },
      });
      const digest = mcpRequestDigest("materialized").slice(0, 6);
      const written = path.join(await mcpDirectory(env.dataDir), `req-${digest}`);
      expect(await exists(written)).toBe(true);

      const later = Date.now() + 2 * DAY;
      await sweepMcpFiles({ runningRequestIds: ["materialized"], now: later });
      expect(await exists(written)).toBe(true);

      await sweepMcpFiles({ runningRequestIds: [], now: later + 2 * DAY });
      expect(await exists(written)).toBe(false);
    });

    test("leave everything else alone", async () => {
      const now = Date.now();
      const old = now - 5 * DAY;
      const otherCore = await writeMcpFile("old", old, `${dataDir}-other`);
      const directory = await mcpDirectory();
      const foreign = path.join(directory, "notes");
      await fs.mkdir(foreign);
      const outside = path.join(scratch, "outside");
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, "kept.txt"), "kept");
      const link = path.join(directory, "req-abcdef");
      await fs.symlink(outside, link);
      const file = await writeMcpFile("old", old);
      await fs.symlink(outside, path.join(path.dirname(file), "link"));
      const request = path.dirname(path.dirname(file));
      for (const target of [foreign, outside, path.dirname(file), request])
        await setTimes(target, old);

      await sweepMcpFiles({ runningRequestIds: [], dataDir, now });

      expect(await exists(request)).toBe(false);
      expect(await fs.readFile(path.join(outside, "kept.txt"), "utf8")).toBe("kept");
      expect(await exists(link)).toBe(true);
      expect(await exists(foreign)).toBe(true);
      expect(await exists(otherCore)).toBe(true);
    });

    test("stay when the directory is a link", async () => {
      const directory = await mcpDirectory();
      const file = await writeMcpFile("old", Date.now() - 5 * DAY);
      const moved = path.join(scratch, "moved");
      await fs.rename(directory, moved);
      await fs.symlink(moved, directory);

      await sweepMcpFiles({ runningRequestIds: [], dataDir });

      expect(await exists(file)).toBe(true);
    });
  });

  describe("files of running tools", () => {
    test("go at the next start, and those of MCP tools and of another Core stay", async () => {
      const left = path.join(await toolTemporaryDirectory(dataDir), "left");
      const other = path.join(await toolTemporaryDirectory(`${dataDir}-other`), "in-use");
      await fs.mkdir(left);
      await fs.writeFile(path.join(left, "output.part"), "output");
      await fs.writeFile(other, "output");
      const mcpFile = await writeMcpFile("ended", Date.now());

      await removeToolTemporaryFiles(dataDir);

      expect(await exists(left)).toBe(false);
      expect(await exists(other)).toBe(true);
      expect(await exists(mcpFile)).toBe(true);
    });

    test("leave no empty directory behind", async () => {
      const root = path.dirname(await toolTemporaryDirectory(dataDir));
      await mcpDirectory();

      await removeToolTemporaryFiles(dataDir);

      expect(await exists(root)).toBe(false);
    });

    test("are not removed through a link", async () => {
      const directory = await toolTemporaryDirectory(dataDir);
      const root = path.dirname(directory);
      const moved = path.join(scratch, "moved");
      await fs.writeFile(path.join(directory, "output.part"), "output");
      await fs.rename(root, moved);
      await fs.symlink(moved, root);

      await removeToolTemporaryFiles(dataDir);
      expect(await exists(path.join(moved, "tools", "output.part"))).toBe(true);

      await fs.unlink(root);
      await fs.mkdir(root);
      await fs.symlink(path.join(moved, "tools"), directory);

      await removeToolTemporaryFiles(dataDir);
      expect(await exists(path.join(moved, "tools", "output.part"))).toBe(true);
    });

    test("go to the system's directory when a link has the place of their own", async () => {
      const directory = await toolTemporaryDirectory(dataDir);
      await fs.rmdir(directory);
      await fs.symlink(scratch, directory);

      expect(await toolTemporaryDirectory(dataDir)).toBe(tmpdir());
      await fs.unlink(directory);
    });
  });

  test("a private directory is closed to other users, also when it existed", async () => {
    const directory = path.join(scratch, "private");
    await fs.mkdir(directory);
    await fs.chmod(directory, 0o755);

    expect((await claimPrivateDirectory(directory)).isOk()).toBe(true);
    expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
  });
});
