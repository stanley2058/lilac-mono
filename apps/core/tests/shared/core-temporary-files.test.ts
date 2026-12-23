import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  claimPrivateDirectory,
  removeToolTemporaryFiles,
  toolTemporaryDirectory,
} from "../../src/shared/core-temporary-files";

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

  function exists(target: string): Promise<boolean> {
    return fs.lstat(target).then(
      () => true,
      () => false,
    );
  }

  describe("files of running tools", () => {
    test("go at the next start, and those of another Core stay", async () => {
      const left = path.join(await toolTemporaryDirectory(dataDir), "left");
      const other = path.join(await toolTemporaryDirectory(`${dataDir}-other`), "in-use");
      await fs.mkdir(left);
      await fs.writeFile(path.join(left, "output.part"), "output");
      await fs.writeFile(other, "output");

      await removeToolTemporaryFiles(dataDir);

      expect(await exists(left)).toBe(false);
      expect(await exists(other)).toBe(true);
    });

    test("leave no empty directory behind", async () => {
      const root = path.dirname(await toolTemporaryDirectory(dataDir));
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
