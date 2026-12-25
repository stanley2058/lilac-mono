import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FileSystem } from "../src";

describe("editFile input validation", () => {
  let root: string;
  let filePath: string;
  let fileSystem: FileSystem;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "lilac-fs-edit-validation-"));
    filePath = path.join(root, "target.txt");
    await writeFile(filePath, "original\n");
    fileSystem = new FileSystem(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe("a file that is not valid UTF-8", () => {
    const bytes = Buffer.from("line one\ncaf\xe9 \xff\xfe\nline three\n", "latin1");
    const refusal = {
      message: expect.stringMatching(/not valid UTF-8 text.*Use bash to edit this file/u),
    };

    beforeEach(() => writeFile(filePath, bytes));
    afterEach(async () => expect(await readFile(filePath)).toEqual(bytes));

    it("is shown by a read, and refused by an edit", async () => {
      const read = await fileSystem.readFile({ path: filePath });
      expect(read).toMatchObject({ success: true, content: "line one\ncaf� ��\nline three\n" });

      const edited = await fileSystem.editFile({
        path: filePath,
        edits: [{ type: "replace_snippet", target: "line three", newText: "line 3" }],
      });
      expect(edited).toMatchObject({ success: false, error: refusal });
    });

    it("gets no anchors from a search, and is refused by an anchored edit", async () => {
      const search = { pattern: "line three", baseDir: root };
      expect(await fileSystem.grep({ ...search, mode: "default" })).toMatchObject({
        results: [{ line: 3 }],
      });
      expect(await fileSystem.grep({ ...search, mode: "hashline" })).toMatchObject({
        results: [],
        error: expect.stringMatching(/not valid UTF-8 text.*Use mode='default' to search it/u),
      });

      const edited = await fileSystem.hashlineEditFile({
        path: filePath,
        edits: [{ op: "append", pos: "3#ZZ", lines: ["line four"] }],
      });
      expect(edited).toMatchObject({ success: false, error: refusal });
    });
  });

  it("replaces a whole file that is not valid UTF-8", async () => {
    await writeFile(filePath, Buffer.from("caf\xe9\n", "latin1"));
    const written = await fileSystem.writeFile({
      path: filePath,
      content: "café\n",
      overwrite: true,
    });
    expect(written).toMatchObject({ success: true, overwritten: true });
    expect(await readFile(filePath, "utf8")).toBe("café\n");
  });
});
