import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { settlePromiseResult } from "@stanley2058/lilac-utils/runtime-utils";
import { toolTemporaryDirectory } from "@stanley2058/lilac-utils/core-temporary-files";
import { preserveToolPanic } from "@stanley2058/lilac-utils/tool-result-adapters";

const run = promisify(execFile);

// A video must be self-contained. Playlists and concat inputs could open other files or URLs.
export const mediaInputOptions = [
  "-v",
  "error",
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  "mov,matroska,avi,mpeg,mpegts,flv,ogg,asf",
];
const probeSchema = z.object({
  format: z.object({
    format_name: z.string(),
    start_time: z.coerce.number().optional(),
    duration: z.coerce.number().positive().optional(),
  }),
  streams: z.array(
    z.object({
      codec_type: z.string(),
      start_time: z.coerce.number().optional(),
      width: z.number().positive().optional(),
      height: z.number().positive().optional(),
      avg_frame_rate: z.string().optional(),
      r_frame_rate: z.string().optional(),
      duration: z.coerce.number().positive().optional(),
      disposition: z.object({ attached_pic: z.number() }),
    }),
  ),
});

export async function probeMedia(source: string, signal?: AbortSignal) {
  const { stdout } = await run(
    "ffprobe",
    [
      ...mediaInputOptions,
      "-show_entries",
      "stream=codec_type,width,height,avg_frame_rate,r_frame_rate,start_time,duration:stream_disposition=attached_pic:format=format_name,start_time,duration",
      "-of",
      "json",
      "-i",
      source,
    ],
    { signal, timeout: 15_000 },
  );
  const { streams, format } = probeSchema.parse(JSON.parse(stdout));
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition.attached_pic);
  return { format, video, hasAudio: streams.some((s) => s.codec_type === "audio") };
}

// FFprobe can report only the first link of a chained Ogg. A new beginning-of-stream
// page after data or an end-of-stream page starts another link.
function isSingleOggLink(bytes: Uint8Array): boolean {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let headers = true;
  while (offset < data.length) {
    if (offset + 27 > data.length || data.toString("latin1", offset, offset + 4) !== "OggS")
      return false;
    const flags = data[offset + 5]!;
    if (!headers && flags & 2) return false;
    if (!(flags & 2) || flags & 4) headers = false;
    // Each lacing value gives the length of one segment of the page body.
    const segments = offset + 27;
    const body = segments + data[offset + 26]!;
    if (body > data.length) return false;
    offset = body;
    for (let i = segments; i < body; i++) offset += data[i]!;
  }
  return offset === data.length;
}

// MP4, WebM, and Ogg signatures alone cannot distinguish an audio recording from a video.
export async function isAudioOnlyContainer(bytes: Uint8Array): Promise<boolean> {
  const result = await settlePromiseResult(async () => {
    await using directory = await fs.mkdtempDisposable(
      path.join(await toolTemporaryDirectory(), "audio-"),
    );
    const source = path.join(directory.path, "recording");
    await fs.writeFile(source, bytes);
    return await probeMedia(source);
  });
  if (result.kind === "panic") return preserveToolPanic(result.panic);
  if (result.kind !== "value" || !result.value.hasAudio || result.value.video) return false;
  return result.value.format.format_name !== "ogg" || isSingleOggLink(bytes);
}
