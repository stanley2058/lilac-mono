import { expect, test } from "bun:test";
import {
  MESSAGE_TEXT_LIMIT,
  PASTED_TEXT_ATTACHMENT_BYTES,
  attachesPastedText,
  isPasteAsTextShortcut,
  namePastedImage,
  pastedTextFile,
} from "../src/pasted-file";

test.each([
  ["image/png", "pasted-image.png"],
  ["image/jpeg", "pasted-image.jpg"],
  ["image/gif", "pasted-image.gif"],
  ["image/webp", "pasted-image.webp"],
  ["image/avif", "pasted-image.avif"],
  ["image/svg+xml", "pasted-image.svg"],
  ["image/x-example", "pasted-image"],
])("names an unnamed %s paste without changing its contents", async (type, name) => {
  const bytes = new Uint8Array([0, 1, 127, 255]);
  const file = new File([bytes], "", { type, lastModified: 1234 });
  const named = namePastedImage(file);
  expect(named.name).toBe(name);
  expect(named.type).toBe(type);
  expect(named.lastModified).toBe(file.lastModified);
  expect(new Uint8Array(await named.arrayBuffer())).toEqual(bytes);
});

test("preserves named images and non-image files", () => {
  for (const file of [
    new File(["image"], "Screenshot.png", { type: "image/png" }),
    new File(["text"], "", { type: "text/plain" }),
  ]) {
    expect(namePastedImage(file)).toBe(file);
  }
});

test("attaches pasted text at 32 KiB of UTF-8", () => {
  const short = () => 0;
  expect(attachesPastedText("", 0, short)).toBe(false);
  expect(attachesPastedText("x".repeat(PASTED_TEXT_ATTACHMENT_BYTES - 1), 0, short)).toBe(false);
  expect(attachesPastedText("x".repeat(PASTED_TEXT_ATTACHMENT_BYTES), 0, short)).toBe(true);
  // Each of these characters is 3 bytes, so the byte threshold arrives at a third of the length.
  const wide = "語".repeat(Math.ceil(PASTED_TEXT_ATTACHMENT_BYTES / 3));
  expect(wide.length).toBeLessThan(PASTED_TEXT_ATTACHMENT_BYTES);
  expect(attachesPastedText(wide, 0, short)).toBe(true);
});

test("attaches pasted text that would push the message past its limit", () => {
  const near = MESSAGE_TEXT_LIMIT - 5;
  expect(attachesPastedText("short", near, () => MESSAGE_TEXT_LIMIT)).toBe(false);
  expect(attachesPastedText("short", near, () => MESSAGE_TEXT_LIMIT + 1)).toBe(true);
});

test("skips measuring the draft while the paste clearly fits", () => {
  const unmeasured = () => {
    throw new Error("measured");
  };
  expect(attachesPastedText("short", MESSAGE_TEXT_LIMIT - 10, unmeasured)).toBe(false);
});

test("names pasted text files without reusing a draft attachment name", async () => {
  const first = pastedTextFile("log line", ["notes.md"]);
  expect(first.name).toBe("pasted-text.txt");
  expect(first.type).toStartWith("text/plain");
  expect(await first.text()).toBe("log line");
  expect(pastedTextFile("log", ["Pasted-Text.txt", "pasted-text-2.txt"]).name).toBe(
    "pasted-text-3.txt",
  );
});

test("recognizes the paste-as-text shortcut", () => {
  const key = { key: "V", code: "KeyV", altKey: false, shiftKey: true };
  expect(isPasteAsTextShortcut({ ...key, ctrlKey: true, metaKey: false }, false)).toBe(true);
  expect(isPasteAsTextShortcut({ ...key, ctrlKey: false, metaKey: true }, true)).toBe(true);
  expect(isPasteAsTextShortcut({ ...key, ctrlKey: false, metaKey: true }, false)).toBe(false);
  expect(
    isPasteAsTextShortcut({ ...key, shiftKey: false, ctrlKey: true, metaKey: false }, false),
  ).toBe(false);
  expect(
    isPasteAsTextShortcut({ ...key, altKey: true, ctrlKey: true, metaKey: false }, false),
  ).toBe(false);
  // Cyrillic layouts report the typed letter on the physical V key.
  expect(isPasteAsTextShortcut({ ...key, key: "М", ctrlKey: true, metaKey: false }, false)).toBe(
    true,
  );
});
