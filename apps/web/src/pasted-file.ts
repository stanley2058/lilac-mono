const imageExtensions: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/svg+xml": "svg",
};

export function namePastedImage(file: File): File {
  if (file.name || !file.type.startsWith("image/")) return file;
  const extension = imageExtensions[file.type];
  return new File([file], extension ? `pasted-image.${extension}` : "pasted-image", {
    type: file.type,
    lastModified: file.lastModified,
  });
}

export const PASTED_TEXT_ATTACHMENT_BYTES = 32 * 1024;
export const MESSAGE_TEXT_LIMIT = 65_536;
const encoder = new TextEncoder();

/**
 * `draftLength` is the current serialized draft length. `inlineLength` returns the serialized
 * draft length if the text were pasted inline.
 */
export function attachesPastedText(
  text: string,
  draftLength: number,
  inlineLength: () => number,
): boolean {
  if (!text) return false;
  if (encoder.encode(text).byteLength >= PASTED_TEXT_ATTACHMENT_BYTES) return true;
  // Measuring serializes the whole draft, so skip it while even doubled escaping would fit.
  if (draftLength + 2 * text.length <= MESSAGE_TEXT_LIMIT) return false;
  return inlineLength() > MESSAGE_TEXT_LIMIT;
}

export function pastedTextFile(text: string, existingNames: readonly string[]): File {
  const names = new Set(existingNames.map((name) => name.toLowerCase()));
  let name = "pasted-text.txt";
  for (let sequence = 2; names.has(name); sequence++) name = `pasted-text-${sequence}.txt`;
  return new File([text], name, { type: "text/plain" });
}

/** Ctrl+Shift+V (Cmd+Shift+V on Apple) makes the browser paste plain text inline. */
export function isPasteAsTextShortcut(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  mac: boolean,
): boolean {
  const key = event.key.toLowerCase();
  // Non-Latin layouts report the typed letter, so fall back to the physical key.
  const isV = /^[a-z]$/.test(key) ? key === "v" : event.code === "KeyV";
  return (
    isV &&
    event.shiftKey &&
    !event.altKey &&
    (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
  );
}
