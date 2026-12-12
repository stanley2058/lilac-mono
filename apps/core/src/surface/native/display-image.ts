import { Result } from "better-result";

import { decodeHeic, isHeic, MAX_IMAGE_PIXELS } from "../../resource/heic";
import { captureError } from "../../shared/error-capture";
import { Semaphore } from "../../workflow/workflow-semaphore";

/** Long edge of the web display copy: sharp in message tiles on 3x displays at about 30 KB. */
export const DISPLAY_IMAGE_EDGE = 1024;
const IMAGE_OPTIONS = { autoOrient: true, maxPixels: MAX_IMAGE_PIXELS };
const RESIZABLE_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const RESIZABLE_FORMATS = new Set(["png", "jpeg", "webp"]);
/** Sources are buffered before the pixel limit applies, so larger files stream as originals. */
export const DISPLAY_SOURCE_MAX_BYTES = 64 * 1024 * 1024;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
// Charged per entry so digests of images served as originals still count toward eviction.
const CACHE_ENTRY_BYTES = 1024;
// PNG always decodes at full size, so one render can briefly hold several hundred MB.
const RENDER_CONCURRENCY = 2;

export type DisplaySize = "thumbnail" | "full";
// Identical bytes can be retained on Discord and uploaded in chat. Only uploads convert HEIC.
type DisplayVariant = DisplaySize | "external-thumbnail";
export type DisplaySource = {
  readonly sha256: string;
  readonly bytes: Uint8Array;
  readonly mediaType?: string;
};
export type DisplayImage =
  | { readonly kind: "display"; readonly sha256: string; readonly body: Blob }
  | { readonly kind: "original" };

const original: DisplayImage = { kind: "original" };

export function isResizableImage(mediaType: string | undefined): boolean {
  return mediaType !== undefined && RESIZABLE_MEDIA_TYPES.has(mediaType);
}

/**
 * Renders web display copies on first request and keeps recent ones in memory by source digest.
 * Browsers decode large originals again on every raster once they overflow the GPU image cache.
 */
export class NativeDisplayImages {
  readonly #cache = new Map<string, DisplayImage>();
  readonly #pending = new Map<string, Promise<DisplayImage | undefined>>();
  readonly #renders = new Semaphore(RENDER_CONCURRENCY);
  #cachedBytes = 0;

  // Requests stop waiting when they abort, so a failed render reports here instead of to them.
  constructor(private readonly reportFatalError: (error: Error) => void) {}

  cached(sha256: string, variant: DisplayVariant = "thumbnail"): DisplayImage | undefined {
    const key = `${variant}:${sha256}`;
    const hit = this.#cache.get(key);
    if (!hit) return undefined;
    this.#cache.delete(key);
    this.#cache.set(key, hit);
    return hit;
  }

  /**
   * Returns the copy cached for the resource's recorded digest, joins a render of the same
   * resource, or reads `source` once a render slot is free. Renders are shared only within one
   * resource, because a refill can change its bytes; the result is cached under the digest
   * `source` reports. Resolves undefined, without caching, when `source` yields nothing.
   */
  render(
    uri: string,
    sha256: string | undefined,
    source: () => Promise<DisplaySource | undefined>,
    variant: DisplayVariant = "thumbnail",
  ): Promise<DisplayImage | undefined> {
    const key = `${variant}:${uri}`;
    const cached = sha256 === undefined ? undefined : this.cached(sha256, variant);
    if (cached) return Promise.resolve(cached);
    const existing = this.#pending.get(key);
    // A joiner whose shared render produced nothing, such as when its initiator lost access,
    // tries its own source.
    if (existing)
      return existing.then((image) => image ?? this.render(uri, sha256, source, variant));
    const pending = Result.tryPromise({
      try: () => this.#renders.use(() => this.#renderSource(source, variant)),
      catch: (cause) => captureError(cause, "Display image render failed"),
    })
      .then((rendered) =>
        rendered.match({
          ok: (image) => image,
          err: (failure) => {
            this.reportFatalError(failure.cause);
            return undefined;
          },
        }),
      )
      .finally(() => this.#pending.delete(key));
    this.#pending.set(key, pending);
    return pending;
  }

  /** Resolves once renders in progress, including joiner retries, have finished. */
  async drain(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled(this.#pending.values());
  }

  async #renderSource(
    source: () => Promise<DisplaySource | undefined>,
    variant: DisplayVariant,
  ): Promise<DisplayImage | undefined> {
    const read = await source();
    if (!read) return undefined;
    const image = await renderDisplayImage(read, variant);
    this.#remember(`${variant}:${read.sha256}`, image);
    return image;
  }

  #remember(cacheKey: string, image: DisplayImage) {
    const replaced = this.#cache.get(cacheKey);
    if (replaced) this.#cachedBytes -= cacheBytes(replaced);
    this.#cache.set(cacheKey, image);
    this.#cachedBytes += cacheBytes(image);
    for (const [key, cached] of this.#cache) {
      if (this.#cachedBytes <= CACHE_MAX_BYTES) break;
      this.#cache.delete(key);
      this.#cachedBytes -= cacheBytes(cached);
    }
  }
}

function cacheBytes(image: DisplayImage): number {
  return CACHE_ENTRY_BYTES + (image.kind === "display" ? image.body.size : 0);
}

async function renderDisplayImage(
  read: DisplaySource,
  variant: DisplayVariant,
): Promise<DisplayImage> {
  const rendered = await Result.tryPromise({
    try: () => resizeForDisplay(read, variant),
    // Undecodable images fall back to the original so the browser reports its own failure.
    catch: () => original,
  });
  return rendered.match({ ok: (image) => image, err: (image) => image });
}

async function resizeForDisplay(
  { sha256, bytes: source, mediaType }: DisplaySource,
  variant: DisplayVariant,
): Promise<DisplayImage> {
  const heic = isHeic(mediaType);
  if (variant === "external-thumbnail" && heic) return original;
  if (variant === "full" && !heic) return original;
  const bytes = heic ? await decodeHeic(source) : source;
  if (!bytes) return original;
  if (variant === "full") {
    const body = await new Bun.Image(bytes, IMAGE_OPTIONS).jpeg({ quality: 92 }).blob();
    return { kind: "display", sha256, body };
  }
  if (!heic && !(await needsWebpResize(bytes))) return original;
  const body = await new Bun.Image(bytes, IMAGE_OPTIONS)
    .resize(DISPLAY_IMAGE_EDGE, DISPLAY_IMAGE_EDGE, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 80 })
    .blob();
  return { kind: "display", sha256, body };
}

async function needsWebpResize(bytes: Uint8Array): Promise<boolean> {
  const { format, width, height } = await new Bun.Image(bytes, IMAGE_OPTIONS).metadata();
  if (!RESIZABLE_FORMATS.has(format) || isAnimated(bytes, format)) return false;
  return Math.max(width, height) > DISPLAY_IMAGE_EDGE;
}

// Bun.Image keeps only the first frame, so animated PNG and WebP files stay original.
function isAnimated(bytes: Uint8Array, format: string): boolean {
  if (format === "webp") return isAnimatedWebp(bytes);
  return format === "png" && isAnimatedPng(bytes);
}

// APNG declares its animation in an acTL chunk before the first IDAT chunk.
function isAnimatedPng(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 8; offset + 8 <= bytes.byteLength; offset += 12 + view.getUint32(offset)) {
    const type = fourCC(bytes, offset + 4);
    if (type === "acTL") return true;
    if (type === "IDAT") return false;
  }
  return false;
}

// Animated WebP sets bit 1 of the flags in the VP8X chunk that follows the RIFF header.
function isAnimatedWebp(bytes: Uint8Array): boolean {
  return fourCC(bytes, 12) === "VP8X" && ((bytes[20] ?? 0) & 0x02) !== 0;
}

function fourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}
