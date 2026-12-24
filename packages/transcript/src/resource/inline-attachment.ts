export const INLINE_ATTACHMENT_MAX_FILE_BYTES = 25 * 1024 * 1024;

export function normalizeMimeType(mimeType: string | undefined): string | undefined {
  if (!mimeType) return undefined;
  const m = mimeType.split(";")[0]?.trim().toLowerCase();
  return m || undefined;
}

export function isTextExtractableMimeType(mimeType: string): boolean {
  if (mimeType.startsWith("text/")) return true;
  if (mimeType.endsWith("+json")) return true;

  return (
    mimeType === "application/json" ||
    mimeType === "application/yaml" ||
    mimeType === "application/x-yaml" ||
    mimeType === "application/xml" ||
    mimeType === "application/javascript" ||
    mimeType === "application/typescript"
  );
}

export function canInlineConversationAttachment(mimeType: string, size: number): boolean {
  const normalized = normalizeMimeType(mimeType);
  if (size > INLINE_ATTACHMENT_MAX_FILE_BYTES) return false;
  if (!normalized) return true;
  return (
    isTextExtractableMimeType(normalized) ||
    isPdfMimeType(normalized) ||
    isImageMimeType(normalized)
  );
}

export function isPdfMimeType(mimeType: string): boolean {
  return mimeType === "application/pdf";
}

export function isImageMimeType(mimeType: string): boolean {
  return mimeType.startsWith("image/");
}
