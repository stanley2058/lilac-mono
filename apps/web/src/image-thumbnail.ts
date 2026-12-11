import { Result } from "better-result";
import { useEffect, useState } from "react";

// Square edge in pixels: sharp for a 1em chip on 3x displays.
const thumbnailEdge = 64;

/**
 * Returns a small copy of an image for icon-sized previews. Chrome cannot keep several
 * multi-megapixel images in its GPU decode cache, so it decodes each one again on every raster,
 * and the composer rasters on every keystroke. Falls back to the source if the image cannot be
 * read as a bitmap.
 */
export function useImageThumbnail(src: string | undefined): string | undefined {
  const [thumbnail, setThumbnail] = useState<{ src: string; url: string }>();
  useEffect(() => {
    if (!src) return;
    // Aborting stops the fetch and skips decoding when the chip goes away mid-generation.
    const controller = new AbortController();
    let created: string | undefined;
    void thumbnailUrl(src, controller.signal).then((url) => {
      if (url !== src) created = url;
      if (controller.signal.aborted) return revoke(created);
      setThumbnail({ src, url });
    });
    return () => {
      controller.abort();
      revoke(created);
    };
  }, [src]);
  return src && thumbnail?.src === src ? thumbnail.url : undefined;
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
  return URL.createObjectURL(await canvas.convertToBlob());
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

function revoke(url: string | undefined) {
  if (url) URL.revokeObjectURL(url);
}
