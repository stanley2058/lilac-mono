import { expect, spyOn, test } from "bun:test";
import { mkdtemp, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localRunner } from "@stanley2058/lilac-remote-runner";
import { FileSystem, readTextWindow } from "../src";

test("streamed windows normalize CRLF across chunks and preserve Unicode paging", async () => {
  async function* chunks() {
    for (const chunk of ["a\r", "\n😀", "\r\nb"]) yield Buffer.from(chunk);
  }
  const window = await readTextWindow({
    chunks: chunks(),
    resolvedPath: "resource://test",
    fileHash: "hash",
    maxOutputBytes: 100,
    maxCharacters: 3,
  });
  expect(window.unwrap()).toMatchObject({
    content: "a\n😀",
    totalLines: 3,
    nextStart: { type: "line", line: 2, column: 1 },
  });
});

test("streamed windows refuse text that is not valid UTF-8", async () => {
  async function* chunks() {
    yield Buffer.from([0x61, 0xff]);
  }
  const window = await readTextWindow({
    chunks: chunks(),
    resolvedPath: "resource://test",
    fileHash: "hash",
    maxOutputBytes: 100,
  });
  expect(window).toMatchObject({
    status: "error",
    error: { message: "The encoded data was not valid for encoding utf-8" },
  });
});

for (const [name, content, line, expected] of [
  ["CRLF", "one\r\ntwo\r\n", 2, "one\r\nnew\r\n"],
  ["each mixed terminator", "a\r\nb\nc\r\nd\n", 4, "a\r\nb\nc\r\nnew\n"],
] as const) {
  test(`hashline anchors and replacement preserve ${name}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "audit-hashline-"));
    try {
      const file = join(root, "a.txt");
      await writeFile(file, content);
      const fs = new FileSystem(root);
      const read = await fs.readFile({
        path: file,
        format: "hashline",
        start: { type: "line", line },
        maxLines: 1,
      });
      if (!read.success || read.format !== "hashline") throw new Error("fixture read failed");
      expect(
        await fs.hashlineEditFile({
          path: file,
          edits: [{ op: "replace", pos: read.hashlineContent, lines: "new" }],
        }),
      ).toMatchObject({ success: true });
      expect(await readFile(file, "utf8")).toBe(expected);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("regex edits use multiline and native replacement tokens, retaining CRLF", async () => {
  const root = await mkdtemp(join(tmpdir(), "audit-text-"));
  try {
    const file = join(root, "a.txt");
    await writeFile(file, "ab\r\nab\r\n");
    const fs = new FileSystem(root);
    const read = await fs.readFile({ path: file });
    expect(read).toMatchObject({ success: true, content: "ab\nab\n" });
    if (!read.success) throw new Error("fixture read failed");
    expect(
      await fs.editFile({
        path: file,
        expectedHash: read.fileHash,
        edits: [
          {
            type: "replace_snippet",
            target: "^(?<first>a)(b)$",
            matching: "regex",
            newText: "$2$<first>:$&:$$",
            occurrence: "all",
            expectedMatches: 2,
          },
        ],
      }),
    ).toMatchObject({ success: true });
    expect(await readFile(file, "utf8")).toBe("ba:ab:$\r\nba:ab:$\r\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a regex edit refuses text that changed during its search, also when it was read again", async () => {
  const root = await mkdtemp(join(tmpdir(), "audit-race-"));
  try {
    const file = join(root, "a.txt");
    await writeFile(file, "one two");
    const fs = new FileSystem(root);
    await fs.readFile({ path: file });
    const call = localRunner.call.bind(localRunner);
    // The first call finds the file's real path, the second one asks for the search.
    let edits = 0;
    using _call = spyOn(localRunner, "call").mockImplementation(
      async (request, schema, options) => {
        const reply = await call(request, schema, options);
        if (request.op === "edit_file" && ++edits === 2) {
          await writeFile(file, "a much longer one two");
          await fs.readFile({ path: file });
        }
        return reply;
      },
    );
    const edited = await fs.editFile({
      path: file,
      edits: [{ type: "replace_snippet", target: "t.o", matching: "regex", newText: "2" }],
    });
    expect(edited).toMatchObject({ success: false, error: { code: "HASH_MISMATCH" } });
    expect(edits).toBe(3);
    expect(await readFile(file, "utf8")).toBe("a much longer one two");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an edit refuses an unread file that a link leads to since the check, even with the same text", async () => {
  const root = await mkdtemp(join(tmpdir(), "audit-link-"));
  try {
    const link = join(root, "link.txt");
    await writeFile(join(root, "read.txt"), "old");
    await writeFile(join(root, "unread.txt"), "old");
    await symlink("read.txt", link);
    const fs = new FileSystem(root);
    await fs.readFile({ path: link });
    const call = localRunner.call.bind(localRunner);
    let edits = 0;
    using _call = spyOn(localRunner, "call").mockImplementation(
      async (request, schema, options) => {
        const reply = await call(request, schema, options);
        if (request.op === "edit_file" && ++edits === 1) {
          await rm(link);
          await symlink("unread.txt", link);
        }
        return reply;
      },
    );
    const edited = await fs.editFile({
      path: link,
      edits: [{ type: "replace_snippet", target: "old", newText: "new" }],
    });
    expect(edited).toMatchObject({ success: false, error: { code: "NOT_READ" } });
    expect(edits).toBe(2);
    expect(await readFile(join(root, "unread.txt"), "utf8")).toBe("old");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("large line reads count skipped newlines and hash raw bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "audit-large-"));
  try {
    const file = join(root, "large.txt");
    const content = "skip\r\n".repeat(2_000_000) + "😀tail\r\n";
    await writeFile(file, content);
    const result = await new FileSystem(root).readFile({
      path: file,
      start: { type: "line", line: 2_000_001 },
      maxLines: 1,
    });
    expect(result).toMatchObject({ success: true, content: "😀tail", totalLines: 2_000_002 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("read preserves a standalone trailing carriage return", async () => {
  const root = await mkdtemp(join(tmpdir(), "audit-cr-"));
  try {
    const file = join(root, "a.txt");
    await writeFile(file, "one\r");
    expect(await new FileSystem(root).readFile({ path: file })).toMatchObject({
      success: true,
      content: "one\r",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const [name, content, target, newText, expected] of [
  ["mixed", "a\r\nb\nc\r\nd\n", "d", "D", "a\r\nb\nc\r\nD\n"],
  ["CRLF target", "a\r\nb\r\n", "a\r\nb", "X", "X\r\n"],
  ["many regex matches", "x = a;\n".repeat(150_000), "a", "b", "x = b;\n".repeat(150_000)],
]) {
  test(`snippet edits preserve endings: ${name}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "review-text-"));
    try {
      const file = join(root, "a");
      await writeFile(file, content!);
      const fs = new FileSystem(root);
      const read = await fs.readFile({ path: file });
      if (!read.success) throw new Error("fixture read failed");
      expect(
        await fs.editFile({
          path: file,
          expectedHash: read.fileHash,
          edits: [
            {
              type: "replace_snippet",
              target: target!,
              newText: newText!,
              matching: name === "many regex matches" ? "regex" : "exact",
              occurrence: "all",
              expectedMatches: "any",
            },
          ],
        }),
      ).toMatchObject({ success: true });
      expect(await readFile(file, "utf8")).toBe(expected!);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
test("rejects a CRLF snippet edit whose newText equals its target", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-noop-"));
  try {
    const file = join(root, "a");
    await writeFile(file, "a\r\nb\r\n");
    const fs = new FileSystem(root);
    const read = await fs.readFile({ path: file });
    if (!read.success) throw new Error("fixture read failed");
    expect(
      await fs.editFile({
        path: file,
        expectedHash: read.fileHash,
        edits: [{ type: "replace_snippet", target: "a\r\nb", newText: "a\r\nb" }],
      }),
    ).toMatchObject({ success: false });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("regex edits build on earlier edits and can cut a surrogate pair", async () => {
  const root = await mkdtemp(join(tmpdir(), "regex-edits-"));
  try {
    const file = join(root, "a");
    await writeFile(file, "one \u{1f600}\n");
    const fs = new FileSystem(root);
    const read = await fs.readFile({ path: file });
    if (!read.success) throw new Error("fixture read failed");
    const edit = (target: string, newText: string, matching: "exact" | "regex" = "regex") => ({
      type: "replace_snippet" as const,
      target,
      newText,
      matching,
    });
    const edits = [
      edit("one", "two", "exact"),
      edit("^t(\\w+)", "s$1"),
      edit("(\\ud83d)(\\ude00)", "$1-$2"),
      edit("\\ud83d-(?=\\ude00)", "\u{1f601}$&"),
      edit("(\\ud83d)-", "$1"),
    ];
    expect(await fs.editFile({ path: file, edits })).toMatchObject({
      success: true,
      replacementsMade: 5,
    });
    expect(await readFile(file, "utf8")).toBe("swo \u{1f601}\u{1f600}\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a regex with nested quantifiers finishes on a large file", async () => {
  const root = await mkdtemp(join(tmpdir(), "regex-speed-"));
  try {
    const file = join(root, "a");
    await writeFile(file, `${"some words, ".repeat(5_000)}\n`);
    const fs = new FileSystem(root);
    await fs.readFile({ path: file });
    const edits = [
      {
        type: "replace_snippet" as const,
        target: "^(\\s*\\w+,?)+\\s*$",
        newText: "x",
        matching: "regex" as const,
      },
    ];
    expect(await fs.editFile({ path: file, edits })).toMatchObject({ success: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
