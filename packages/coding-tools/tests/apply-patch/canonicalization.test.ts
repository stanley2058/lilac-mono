import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { applyPatch } from "../../src/apply-patch";

describe("apply_patch canonicalization failures", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "lilac-apply-patch-canonicalization-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("preserves the filesystem error and does not apply a patch through a cyclic symlink", async () => {
    const cyclicPath = path.join(root, "cyclic");
    await symlink("cyclic", cyclicPath);

    const applied = await applyPatch({
      baseDir: root,
      patchText: "*** Begin Patch\n*** Add File: cyclic/created.txt\n+blocked\n*** End Patch",
      denyPaths: [path.join(root, "denied")],
    });
    expect(applied).toMatchObject({
      status: "error",
      error: {
        _tag: "ApplyPatchOperationError",
        operation: `canonicalizing ${path.join(cyclicPath, "created.txt")}`,
        message: expect.stringMatching(/^ELOOP: .*'$/u),
      },
    });
    await expect(readFile(path.join(cyclicPath, "created.txt"), "utf8")).rejects.toMatchObject({
      code: "ELOOP",
    });
  });

  it("denies descendants when the filesystem root is denied", async () => {
    const applied = await applyPatch({
      baseDir: root,
      patchText: "*** Begin Patch\n*** Add File: created.txt\n+blocked\n*** End Patch",
      denyPaths: [path.parse(root).root],
    });
    expect(applied.isErr() && applied.error.message).toContain("Access denied");
    await expect(readFile(path.join(root, "created.txt"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
