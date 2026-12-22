import { displayImageUrl } from "./http";

export function isHeicImage(mediaType: string | undefined, name: string): boolean {
  if (!mediaType || mediaType === "application/octet-stream") return /\.hei[cf]$/iu.test(name);
  return /^image\/hei[cf](?:-sequence)?$/iu.test(mediaType);
}

export function fullImageUrl(href: string, mediaType: string | undefined, name: string) {
  const src = isHeicImage(mediaType, name) ? displayImageUrl(href, "full") : href;
  return src !== href || mediaType?.startsWith("image/") ? src : undefined;
}

export function thumbnailImageUrl(href: string, mediaType: string | undefined): string {
  // Core never resizes GIFs, so a second URL would only download the original again.
  return mediaType === "image/gif" ? href : displayImageUrl(href);
}

// HEIC thumbnails use the server copy once the upload is ready.
export function localImagePreview(file: File): string | undefined {
  if (!file.type.startsWith("image/") || isHeicImage(file.type, file.name)) return undefined;
  return URL.createObjectURL(file);
}
