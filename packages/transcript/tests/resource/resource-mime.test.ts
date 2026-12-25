import { describe, expect, it } from "bun:test";

import {
  classifyResourcePrefix,
  createUtf8ResourceValidator,
  hasResourceTextFilenameHint,
  isResourceTextMediaType,
} from "../../src/resource/resource-mime";

const encoder = new TextEncoder();

function classify(
  prefix: Uint8Array,
  options: { declaredMediaType?: string; filename?: string } = {},
) {
  return classifyResourcePrefix({ ...options, prefix });
}

describe("resource MIME classification", () => {
  it("recognizes text filename extensions in any case", () => {
    expect(hasResourceTextFilenameHint("document.md")).toBe(true);
    expect(hasResourceTextFilenameHint("CONFIG.YAML")).toBe(true);
    expect(hasResourceTextFilenameHint("image.png")).toBe(false);
    expect(hasResourceTextFilenameHint("README")).toBe(false);
    expect(hasResourceTextFilenameHint(undefined)).toBe(false);
  });

  it("lets trusted binary signatures override declared and filename text hints", async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);

    await expect(
      classify(pdf, { declaredMediaType: "text/plain", filename: "notes.txt" }),
    ).resolves.toEqual({ kind: "pdf", mediaType: "application/pdf" });

    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0]);
    await expect(classify(zip, { filename: "archive.txt" })).resolves.toMatchObject({
      kind: "binary",
      mediaType: "application/zip",
    });
  });

  it("requires matching signatures for images and PDFs", async () => {
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0x49, 0x48, 0x44, 0x52,
    ]);

    await expect(classify(png, { declaredMediaType: "text/plain" })).resolves.toEqual({
      kind: "image",
      mediaType: "image/png",
    });
    await expect(
      classify(encoder.encode("not an image"), { declaredMediaType: "image/png" }),
    ).resolves.toEqual({ kind: "binary" });
    await expect(
      classify(encoder.encode("not a pdf"), { filename: "report.pdf" }),
    ).resolves.toEqual({ kind: "binary" });
  });

  it("requires a declared or filename-derived text hint", async () => {
    const bytes = encoder.encode("plain UTF-8 text\n");

    await expect(
      classify(bytes, { declaredMediaType: "Text/Plain; charset=UTF-8" }),
    ).resolves.toEqual({ kind: "text", mediaType: "text/plain", encoding: "utf-8" });
    await expect(classify(bytes, { filename: "config.yaml" })).resolves.toEqual({
      kind: "text",
      mediaType: "application/yaml",
      encoding: "utf-8",
    });
    await expect(classify(bytes)).resolves.toEqual({
      kind: "binary",
    });
  });

  it("treats NUL-containing hinted text as binary", async () => {
    await expect(
      classify(encoder.encode("before\0after"), { filename: "message.txt" }),
    ).resolves.toEqual({ kind: "binary" });
  });

  it("separates bounded prefix classification from full-stream UTF-8 validation", async () => {
    await expect(
      classifyResourcePrefix({
        prefix: new Uint8Array([0x68, 0x69, 0xe2]),
        filename: "message.txt",
      }),
    ).resolves.toEqual({ kind: "text", mediaType: "text/plain", encoding: "utf-8" });

    const validator = createUtf8ResourceValidator();
    expect(validator.observe(new Uint8Array([0x68, 0x69, 0xe2])).isOk()).toBe(true);
    expect(validator.observe(new Uint8Array([0x82, 0xac])).isOk()).toBe(true);
    expect(validator.finish().isOk()).toBe(true);

    const invalid = createUtf8ResourceValidator();
    expect(invalid.observe(new Uint8Array([0xe2])).isOk()).toBe(true);
    expect(invalid.observe(new Uint8Array([0x28])).isErr()).toBe(true);
    await expect(
      classify(new Uint8Array([0xe2, 0x28]), { filename: "message.txt" }),
    ).resolves.toEqual({ kind: "binary" });
  });

  it("accepts a UTF-8 BOM and rejects a sequence that the end cuts", () => {
    const withBom = createUtf8ResourceValidator();
    expect(withBom.observe(encoder.encode("\uFEFFhello 世界\n")).isOk()).toBe(true);
    expect(withBom.finish().isOk()).toBe(true);

    const truncated = createUtf8ResourceValidator();
    expect(truncated.observe(new Uint8Array([0x68, 0x69, 0xe2, 0x82])).isOk()).toBe(true);
    expect(truncated.finish().isErr()).toBe(true);
  });

  it("recognizes structured text types and rejects binary image declarations as text", () => {
    expect(isResourceTextMediaType("application/vnd.api+json")).toBe(true);
    expect(isResourceTextMediaType("image/svg+xml; charset=utf-8")).toBe(true);
    expect(isResourceTextMediaType("image/png")).toBe(false);
  });
});
