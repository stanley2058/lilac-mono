import { Result } from "better-result";
import { useEffect, useState } from "react";

// Square edge in pixels: sharp for a 1em chip on 3x displays.
const thumbnailEdge = 64;

/** Maps each source URL to the URL its chip shows. */
export type ThumbnailCache = Map<string, string>;

/**
 * Chrome cannot keep several multi-megapixel images in its GPU decode cache, so it decodes each one
 * again on every raster, and the composer rasters on every keystroke.
 *
 * Moving an attachment to another line remounts its chip. The cache shows its thumbnail at once.
 */
export function useImageThumbnail(
  src: string | undefined,
  cache: ThumbnailCache,
): string | undefined {
  const [thumbnail, setThumbnail] = useState<{ src: string; url: string }>();
  useEffect(() => {
    if (!src || cache.has(src)) return;
    const controller = new AbortController();
    void thumbnailUrl(src, controller.signal).then((url) => {
      if (controller.signal.aborted) return;
      cache.set(src, url);
      setThumbnail({ src, url });
    });
    return () => controller.abort();
  }, [src, cache]);
  if (!src) return undefined;
  return thumbnail?.src === src ? thumbnail.url : cache.get(src);
}

function thumbnailUrl(src: string, signal: AbortSignal): Promise<string> {
  return Result.tryPromise({
    try: () => createThumbnail(src, signal),
    catch: () => src,
  }).then((result) => result.match({ ok: (url) => url, err: (url) => url }));
}

async function createThumbnail(src: string, signal: AbortSignal): Promise<string> {
  const image = await createImageBitmap(await (await fetch(src, { signal })).blob());
  if (signal.aborted) {
    image.close();
    return src;
  }
  const drawn = Result.try({ try: () => drawCenterSquare(image), catch: () => null });
  image.close();
  const canvas = drawn.match({ ok: (value) => value, err: (value) => value });
  if (!canvas) return src;
  return (await readDataUrl(await canvas.convertToBlob())) ?? src;
}

/** Unlike an object URL, a cached data URL needs no revocation. */
function readDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : null);
    reader.readAsDataURL(blob);
  });
}

/** Crops the center square, matching the chip's `object-fit: cover`. */
function drawCenterSquare(image: ImageBitmap): OffscreenCanvas | null {
  const side = Math.min(image.width, image.height);
  const edge = Math.max(1, Math.min(thumbnailEdge, side));
  const canvas = new OffscreenCanvas(edge, edge);
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.imageSmoothingQuality = "high";
  const x = (image.width - side) / 2;
  const y = (image.height - side) / 2;
  context.drawImage(image, x, y, side, side, 0, 0, edge, edge);
  return canvas;
}
