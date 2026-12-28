import { expect, test } from "bun:test";
import { mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyPatch, parsePatch } from "../src/apply-patch";

async function patchedFile(name: string, before: string, patchText: string): Promise<string> {
  await using root = await mkdtempDisposable(join(tmpdir(), "patch-parser-"));
  await writeFile(join(root.path, name), before);
  (await applyPatch({ baseDir: root.path, patchText })).unwrap();
  return await readFile(join(root.path, name), "utf8");
}

test("patch parser preserves colon paths with CRLF", async () => {
  const parsed = await parsePatch(
    [
      "*** Begin Patch",
      "*** Update File: a:b",
      "*** Move to: c:d",
      "@@",
      "-before",
      "+after",
      "*** End of File",
      "*** End Patch",
    ].join("\r\n"),
  );
  expect(parsed.unwrap()).toEqual([{ type: "update", path: "a:b", movePath: "c:d" }]);
});

test("an EOF marker selects the last match", async () => {
  const patchText = [
    "*** Begin Patch",
    "*** Update File: a",
    "@@",
    "-before",
    "+after",
    "*** End of File",
    "*** End Patch",
  ].join("\r\n");
  expect(await patchedFile("a", "before\nx\nbefore\n", patchText)).toBe("before\nx\nafter\n");
});

for (const [header, message] of [
  ["Add", "Invalid add line: expected + prefix"],
  ["Update", "Invalid update chunk: expected prefixed lines"],
]) {
  test(`rejects unprefixed ${header} lines`, async () => {
    const parsed = await parsePatch(
      `*** Begin Patch\n*** ${header} File: a\n${header === "Update" ? "@@\n" : ""}unprefixed\n*** End Patch`,
    );
    expect(parsed).toMatchObject({
      status: "error",
      error: { _tag: "ApplyPatchOperationError", operation: "parsing the patch", message },
    });
  });
}

test("keeps a space-prefixed blank context line before the next header", async () => {
  const patchText = "*** Begin Patch\n*** Update File: a\n@@\n+x\n \n*** End Patch";
  expect(await patchedFile("a", "one\n\ntwo\n", patchText)).toBe("one\nx\n\ntwo\n");
});

test("parses many blank separator lines in linear time", async () => {
  const blanks = Array.from({ length: 50_000 }, () => "").join("\n");
  const started = performance.now();
  const parsed = await parsePatch(
    `*** Begin Patch\n*** Update File: a\n@@\n-a\n+b\n${blanks}\n@@\n-c\n+d\n*** End Patch`,
  );
  expect(parsed.unwrap()).toEqual([{ type: "update", path: "a" }]);
  expect(performance.now() - started).toBeLessThan(250);
});
