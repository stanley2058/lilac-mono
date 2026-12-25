import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  createOwnedTestTempRoot,
  reapStaleTestTempRoots,
  removeOwnedTestTempRoot,
  resolveTestTempBaseDirectory,
  selectTestTempBaseDirectory,
  TEST_TEMP_ROOT_PREFIX,
} from "./test-temp-root";

const sandboxes: string[] = [];

function createSandbox(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "lilac-test-temp-root-test-"));
  sandboxes.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of sandboxes.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("owned test temp roots", () => {
  test("creates separate data and temporary directories", () => {
    const baseDirectory = createSandbox();
    const owned = createOwnedTestTempRoot(baseDirectory);

    expect(path.basename(owned.rootDirectory)).toStartWith(TEST_TEMP_ROOT_PREFIX);
    expect(existsSync(owned.dataDirectory)).toBe(true);
    expect(existsSync(owned.tempDirectory)).toBe(true);

    removeOwnedTestTempRoot(owned);
    expect(existsSync(owned.rootDirectory)).toBe(false);
  });

  test("preserves a root while its owner lock is held", () => {
    const baseDirectory = createSandbox();
    const owned = createOwnedTestTempRoot(baseDirectory);

    expect(reapStaleTestTempRoots(baseDirectory)).toEqual([]);
    expect(existsSync(owned.rootDirectory)).toBe(true);
  });

  test("removes a root after its ownership lock is released", () => {
    const baseDirectory = createSandbox();
    const owned = createOwnedTestTempRoot(baseDirectory);
    owned.releaseOwnership();

    expect(reapStaleTestTempRoots(baseDirectory)).toEqual([owned.rootDirectory]);
    expect(existsSync(owned.rootDirectory)).toBe(false);
  });

  test("preserves a live child root and reaps it after the child is killed", async () => {
    const baseDirectory = createSandbox();
    const helperUrl = new URL("./test-temp-root.ts", import.meta.url).href;
    const script = [
      `import { createOwnedTestTempRoot } from ${JSON.stringify(helperUrl)};`,
      "const owned = createOwnedTestTempRoot(process.env.LILAC_CRASH_TEST_BASE);",
      "process.stdout.write(`${owned.rootDirectory}\\n`);",
      "setInterval(() => {}, 60_000);",
    ].join("\n");
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, LILAC_CRASH_TEST_BASE: baseDirectory },
      stderr: "inherit",
      stdout: "pipe",
    });
    const reader = child.stdout.getReader();

    try {
      const decoder = new TextDecoder();
      let output = "";

      while (!output.includes("\n")) {
        const next = await reader.read();
        if (next.done) throw new Error("crash fixture exited before reporting its temp root");
        output += decoder.decode(next.value, { stream: true });
      }

      const rootDirectory = output.slice(0, output.indexOf("\n"));
      expect(existsSync(rootDirectory)).toBe(true);
      expect(reapStaleTestTempRoots(baseDirectory)).toEqual([]);

      child.kill(9);
      await child.exited;

      expect(reapStaleTestTempRoots(baseDirectory)).toEqual([rootDirectory]);
      expect(existsSync(rootDirectory)).toBe(false);
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      child.kill(9);
      await child.exited;
    }
  });

  test("reaps a child killed during root initialization", async () => {
    const baseDirectory = createSandbox();
    const helperUrl = new URL("./test-temp-root.ts", import.meta.url).href;
    const script = [
      `import { createOwnedTestTempRoot } from ${JSON.stringify(helperUrl)};`,
      "createOwnedTestTempRoot(process.env.LILAC_CRASH_TEST_BASE, {",
      "  onRootCreated(rootDirectory) {",
      "    process.stdout.write(`${rootDirectory}\\n`);",
      "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);",
      "  },",
      "});",
    ].join("\n");
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, LILAC_CRASH_TEST_BASE: baseDirectory },
      stderr: "inherit",
      stdout: "pipe",
    });
    const reader = child.stdout.getReader();

    try {
      const decoder = new TextDecoder();
      let output = "";

      while (!output.includes("\n")) {
        const next = await reader.read();
        if (next.done) throw new Error("crash fixture exited before reporting its temp root");
        output += decoder.decode(next.value, { stream: true });
      }

      const rootDirectory = output.slice(0, output.indexOf("\n"));
      expect(existsSync(rootDirectory)).toBe(true);
      expect(reapStaleTestTempRoots(baseDirectory)).toEqual([]);

      child.kill(9);
      await child.exited;

      expect(reapStaleTestTempRoots(baseDirectory)).toEqual([rootDirectory]);
      expect(existsSync(rootDirectory)).toBe(false);
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      child.kill(9);
      await child.exited;
    }
  });

  test("removes a root left incomplete during initialization", () => {
    const baseDirectory = createSandbox();
    const seed = createOwnedTestTempRoot(baseDirectory);
    const scopedPrefix = seed.rootDirectory.slice(0, -6);
    removeOwnedTestTempRoot(seed);
    const incomplete = mkdtempSync(scopedPrefix);

    expect(reapStaleTestTempRoots(baseDirectory)).toEqual([incomplete]);
    expect(existsSync(incomplete)).toBe(false);
  });

  test("preserves prefix matches without an exact mkdtemp suffix", () => {
    const baseDirectory = createSandbox();
    const directory = path.join(baseDirectory, `${TEST_TEMP_ROOT_PREFIX}named`);
    const owned = createOwnedTestTempRoot(baseDirectory);
    mkdirSync(directory);
    owned.releaseOwnership();

    expect(reapStaleTestTempRoots(baseDirectory)).toEqual([owned.rootDirectory]);
    expect(existsSync(directory)).toBe(true);
  });

  test("requires an absolute existing temporary base", () => {
    const baseDirectory = createSandbox();

    expect(resolveTestTempBaseDirectory(baseDirectory)).toBe(baseDirectory);
    expect(() => resolveTestTempBaseDirectory("relative")).toThrow("must be absolute");
    expect(() => resolveTestTempBaseDirectory(path.join(baseDirectory, "missing"))).toThrow();
  });

  test("falls back to a shorter writable temp base when default TMPDIR leaves insufficient Unix socket headroom", () => {
    const fallbackDirectory = createSandbox();
    const longDirectory = path.join(
      fallbackDirectory,
      "nested-long-tmpdir-segment-for-unix-sockets",
    );
    mkdirSync(longDirectory, { recursive: true });

    expect(
      selectTestTempBaseDirectory({
        defaultTempDir: longDirectory,
        fallbackTempDir: fallbackDirectory,
      }),
    ).toBe(fallbackDirectory);
    expect(
      selectTestTempBaseDirectory({
        explicitBase: longDirectory,
        fallbackTempDir: fallbackDirectory,
      }),
    ).toBe(longDirectory);
    expect(
      selectTestTempBaseDirectory({
        defaultTempDir: longDirectory,
        fallbackTempDir: path.join(fallbackDirectory, "missing"),
      }),
    ).toBe(longDirectory);
  });
});
