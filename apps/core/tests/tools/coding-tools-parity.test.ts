import {
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "bun:test";
import {
  createEditFileInputSchema,
  createGrepInputSchema,
  createReadFileInputSchema,
  LEVEL1_TOOL_NAMES,
  applyPatchInputSchema,
  bashInputSchema as sharedBashInputSchema,
  editFileInputSchema as sharedEditFileInputSchema,
  fuzzySearchInputSchema as sharedFuzzySearchInputSchema,
  globInputSchema as sharedGlobInputSchema,
  grepInputSchema as sharedGrepInputSchema,
  readFileInputSchema as sharedReadFileInputSchema,
} from "@stanley2058/lilac-coding-tools/schemas";
import { parsePatchResult as parseSharedPatch } from "@stanley2058/lilac-coding-tools/apply-patch";
import {
  FileSystemOperationFailed,
  nodeFileSystemHost,
  type FileSystemHost,
} from "@stanley2058/lilac-fs";
import { Result } from "better-result";

import { BUILTIN_LEVEL1_TOOLS, createLocalToolSpecs } from "../../src/plugins/builtin/local-tools";

import { applyHunks, applyHunksResult } from "@stanley2058/lilac-coding-tools/apply-patch-core";
import { bashInputSchema } from "@stanley2058/lilac-execution/bash";
import {
  editFileInputZod,
  fuzzySearchInputZod,
  globInputZod,
  grepInputZod,
  readFileInputZod,
} from "@stanley2058/lilac-execution/fs/fs";

describe("Core coding-tools parity", () => {
  it("keeps the complete built-in Level-1 registry aligned", () => {
    expect(Object.keys(BUILTIN_LEVEL1_TOOLS)).toEqual([...LEVEL1_TOOL_NAMES]);
    expect(Object.keys(BUILTIN_LEVEL1_TOOLS)).not.toContain("batch");
    for (const name of LEVEL1_TOOL_NAMES) {
      expect(BUILTIN_LEVEL1_TOOLS[name].name).toBe(name);
      expect(BUILTIN_LEVEL1_TOOLS[name].formatArgs).toBeFunction();
      expect(BUILTIN_LEVEL1_TOOLS[name].summarizeFailure).toBeFunction();
    }
    expect(createLocalToolSpecs().map((spec) => spec.name)).toEqual([...LEVEL1_TOOL_NAMES]);
  });

  it("uses package-owned baseline input schemas", () => {
    expect(bashInputSchema).toBe(sharedBashInputSchema);
    expect(readFileInputZod).toBe(sharedReadFileInputSchema);
    expect(globInputZod).toBe(sharedGlobInputSchema);
    expect(grepInputZod).toBe(sharedGrepInputSchema);
    expect(fuzzySearchInputZod).toBe(sharedFuzzySearchInputSchema);
    expect(editFileInputZod).toBe(sharedEditFileInputSchema);
  });

  it("retains representative Core contract fields in shared schemas", () => {
    expect(
      bashInputSchema.safeParse({
        command: "pwd",
        cwd: "host:/repo",
        stdinMode: "error",
        dangerouslyAllow: true,
      }).success,
    ).toBe(true);
    expect(
      readFileInputZod.safeParse({
        path: "src/index.ts",
        cwd: "host:/repo",
        start: { type: "line", line: 1, column: 0 },
        maxCharacters: 40 * 1024,
      }).success,
    ).toBe(true);
    expect(
      applyPatchInputSchema.safeParse({
        patchText: "*** Begin Patch\n*** Delete File: old.ts\n*** End Patch",
        cwd: "host:/repo",
      }).success,
    ).toBe(true);

    const hashlineRead = createReadFileInputSchema({ hashlineEnabled: true });
    const hashlineGrep = createGrepInputSchema(true);
    const hashlineEdit = createEditFileInputSchema(true);
    expect(hashlineRead.safeParse({ path: "src/index.ts", format: "hashline" }).success).toBe(true);
    expect(hashlineGrep.safeParse({ pattern: "needle", mode: "hashline" }).success).toBe(true);
    expect(hashlineGrep.safeParse({ pattern: "needle", path: "host:/repo" }).success).toBe(true);
    expect(hashlineGrep.safeParse({ pattern: "needle", cwd: "host:/repo" }).success).toBe(false);
    expect(grepInputZod.safeParse({ pattern: "needle", includeContextLines: 1 }).success).toBe(
      false,
    );
    expect(
      hashlineEdit.safeParse({
        path: "src/index.ts",
        cwd: "host:/repo",
        edits: [{ op: "replace", pos: "1#abcd", lines: ["replacement"] }],
      }).success,
    ).toBe(true);
    expect(
      createEditFileInputSchema(false).safeParse({
        path: "src/index.ts",
        edits: [{ op: "replace", pos: "1#abcd" }],
      }).success,
    ).toBe(false);
  });

  it("executes the shared parser output with Core for trailing empty old lines", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lilac-patch-parity-"));
    const coreDir = path.join(root, "core");
    const patchText = [
      "*** Begin Patch",
      "*** Update File: file.txt",
      "@@",
      "-target",
      "-",
      "+changed",
      "*** End Patch",
    ].join("\n");

    try {
      await mkdir(coreDir);
      await writeFile(path.join(coreDir, "file.txt"), "target\n");
      await applyHunks(coreDir, parseSharedPatch(patchText).unwrap());
      expect(await readFile(path.join(coreDir, "file.txt"), "utf8")).toBe("changed\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("applies add, move, and delete hunks and refuses directory deletion", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lilac-core-patch-mutations-"));
    try {
      await writeFile(path.join(root, "old.txt"), "old\n");
      const hunks = parseSharedPatch(
        [
          "*** Begin Patch",
          "*** Add File: added.txt",
          "+added",
          "*** Update File: old.txt",
          "*** Move to: moved.txt",
          "@@",
          "-old",
          "+new",
          "*** Delete File: added.txt",
          "*** End Patch",
        ].join("\n"),
      ).unwrap();
      (await applyHunksResult(root, hunks)).unwrap();
      expect(await readFile(path.join(root, "moved.txt"), "utf8")).toBe("new\n");
      await expect(readFile(path.join(root, "old.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(path.join(root, "added.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });

      await mkdir(path.join(root, "directory"));
      expect(await applyHunksResult(root, [{ type: "delete", path: "directory" }])).toMatchObject({
        status: "error",
        error: { _tag: "ApplyPatchDirectoryDeleteDenied" },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  const allLinks = { "link.txt": "a.txt", "outer.txt": "link.txt" };

  async function patchFiles(files: Record<string, string>, hunks: string[], host?: FileSystemHost) {
    const root = await mkdtemp(path.join(tmpdir(), "lilac-core-patch-plan-"));
    try {
      for (const [name, text] of Object.entries(files)) {
        await writeFile(path.join(root, name), text);
      }
      for (const [name, target] of Object.entries(allLinks))
        await symlink(target, path.join(root, name));
      const patch = ["*** Begin Patch", ...hunks, "*** End Patch"].join("\n");
      const result = await applyHunksResult(root, parseSharedPatch(patch).unwrap(), { host });
      const after: Record<string, string> = {};
      const links: Record<string, string> = {};
      for (const entry of await readdir(root, { withFileTypes: true })) {
        const file = path.join(root, entry.name);
        if (entry.isFile()) after[entry.name] = await readFile(file, "utf8");
        if (entry.isSymbolicLink()) links[entry.name] = await readlink(file);
      }
      const message = result.isErr() ? result.error.message : "";
      return { message: message.replaceAll(`${root}/`, ""), after, links };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("changes no file when a later hunk does not fit", async () => {
    const files = { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" };
    const { message, after, links } = await patchFiles(files, [
      "*** Add File: new.txt",
      "+new",
      "*** Update File: a.txt",
      "*** Move to: moved.txt",
      "@@",
      "-a",
      "+A",
      "*** Delete File: b.txt",
      "*** Update File: c.txt",
      "@@",
      "-missing",
      "+C",
    ]);
    expect(message).toBe("Failed to find expected lines in c.txt:\nmissing");
    expect(after).toEqual(files);
    expect(links).toEqual(allLinks);
  });

  it("lets each hunk see what the hunks before it do to the same file", async () => {
    const { message, after, links } = await patchFiles(
      { "a.txt": "1\n2\n3\n", "b.txt": "b\n", "c.txt": "c\n" },
      [
        "*** Update File: a.txt",
        "@@",
        "-1",
        "+one",
        "*** Update File: link.txt",
        "@@",
        " one",
        "-2",
        "+two",
        "*** Delete File: link.txt",
        "*** Update File: a.txt",
        "@@",
        " two",
        "-3",
        "+three",
        "*** Delete File: b.txt",
        "*** Add File: b.txt",
        "+again",
        "*** Update File: b.txt",
        "@@",
        "-again",
        "+and again",
        "*** Update File: c.txt",
        "*** Move to: d.txt",
        "@@",
        "-c",
        "+d",
        "*** Update File: d.txt",
        "@@",
        "-d",
        "+D",
      ],
    );
    expect({ message, after, links }).toEqual({
      message: "",
      after: { "a.txt": "one\ntwo\nthree\n", "b.txt": "and again\n", "d.txt": "D\n" },
      links: { "outer.txt": "link.txt" },
    });
  });

  it("refuses to update a file that an earlier hunk moved away", async () => {
    const files = { "a.txt": "a\n" };
    const { message, after } = await patchFiles(files, [
      "*** Update File: a.txt",
      "*** Move to: b.txt",
      "@@",
      "-a",
      "+b",
      "*** Update File: a.txt",
      "@@",
      "-a",
      "+c",
    ]);
    expect(message).toBe(
      "Failed to update a.txt: an earlier hunk of this patch deletes or moves it",
    );
    expect(after).toEqual(files);
  });

  it.each([
    ["an update", ["*** Delete File: link.txt", "*** Update File: outer.txt", "@@", "-a", "+b"]],
    [
      "an update after a move",
      [
        "*** Update File: link.txt",
        "*** Move to: moved.txt",
        "@@",
        "-a",
        "+b",
        "*** Update File: outer.txt",
        "@@",
        "-a",
        "+b",
      ],
    ],
    [
      "a move",
      [
        "*** Delete File: link.txt",
        "*** Update File: outer.txt",
        "*** Move to: moved.txt",
        "@@",
        "-a",
        "+b",
      ],
    ],
    ["an added file", ["*** Delete File: link.txt", "*** Add File: outer.txt", "+b"]],
  ])("refuses %s through a link that an earlier hunk removes", async (_name, hunks) => {
    const files = { "a.txt": "a\n" };
    const { message, after, links } = await patchFiles(files, hunks);
    expect(message).toBe(
      "Failed to update outer.txt: it is a link, and an earlier hunk of this patch deletes or moves another link to the same file",
    );
    expect(after).toEqual(files);
    expect(links).toEqual(allLinks);
  });

  it("deletes both links to a file and edits the file itself", async () => {
    const result = await patchFiles({ "a.txt": "a\n" }, [
      "*** Delete File: link.txt",
      "*** Delete File: outer.txt",
      "*** Update File: a.txt",
      "@@",
      "-a",
      "+b",
    ]);
    expect(result).toEqual({ message: "", after: { "a.txt": "b\n" }, links: {} });
  });

  it("names the files that have changed when a write fails", async () => {
    const host: FileSystemHost = {
      ...nodeFileSystemHost,
      async writeText(file, content, options) {
        if (!file.endsWith("full.txt"))
          return await nodeFileSystemHost.writeText(file, content, options);
        return Result.err(
          new FileSystemOperationFailed({
            operation: "write file",
            code: "ENOSPC",
            message: "ENOSPC: no space left on device, write",
          }),
        );
      },
    };
    const hunks = [
      "*** Update File: a.txt",
      "*** Move to: moved.txt",
      "@@",
      "-a",
      "+A",
      "*** Add File: full.txt",
      "+full",
      "*** Add File: later.txt",
      "+later",
    ];
    const { message, after } = await patchFiles({ "a.txt": "a\n" }, hunks, host);
    expect(message).toBe(
      "ENOSPC: no space left on device, write\nThe patch stopped while writing full.txt. It has already changed these files:\nM moved.txt\nD a.txt",
    );
    expect(after).toEqual({ "moved.txt": "A\n" });
  });

  it("stops before the next hunk when cancelled after a completed write", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "lilac-core-patch-cancellation-"));
    const controller = new AbortController();
    const host: FileSystemHost = {
      ...nodeFileSystemHost,
      async writeText(file, content, options) {
        const written = await nodeFileSystemHost.writeText(file, content, options);
        controller.abort();
        return written;
      },
    };
    try {
      const result = await applyHunksResult(
        root,
        [
          { type: "add", path: "first.txt", contents: "first" },
          { type: "add", path: "later.txt", contents: "later" },
        ],
        { signal: controller.signal, host },
      );
      expect(result).toMatchObject({ status: "error", error: { _tag: "ApplyPatchCancelled" } });
      expect(result.isErr() && result.error.message).toEndWith("\nA first.txt");
      expect(await readFile(path.join(root, "first.txt"), "utf8")).toBe("first");
      await expect(readFile(path.join(root, "later.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
