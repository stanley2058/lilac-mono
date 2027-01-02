import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export const PICTURE = "media/picture.png";
export const PAPER = "media/paper.pdf";
export const VIDEO = "media/video.mp4";
/** What the video is, as `generate.sh` beside its source makes it. */
export const VIDEO_FACTS = { duration: 4, width: 160, height: 90, sourceFps: 10, hasAudio: false };
const SOURCE = "packages/execution/tests/fixtures/read-video/silent.mp4";
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** A picture that is unlike all others. Readers ignore what follows its end. */
export function pictureOf(name: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.concat([Buffer.from(PIXEL, "base64"), Buffer.from(name)]));
}

export function paperOf(name: string): string {
  return `%PDF-1.4 a paper on ${name}`;
}

/** Tells the content of a file in the result that a model reads. */
export function markOf(mediaType: string, bytes: Uint8Array | string): string {
  return `[${mediaType} ${Bun.hash.crc32(bytes).toString(16)}]`;
}

export function createMedia(workspace: string, root: string): void {
  mkdirSync(path.join(workspace, "media"));
  writeFileSync(path.join(workspace, PICTURE), pictureOf(PICTURE));
  writeFileSync(path.join(workspace, PAPER), paperOf(PAPER));
  copyFileSync(path.join(root, SOURCE), path.join(workspace, VIDEO));
}
