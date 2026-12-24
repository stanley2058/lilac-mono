import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { tool } from "ai";
import { z } from "zod";
import { mediaInputOptions, probeMedia } from "@stanley2058/lilac-transcript/resource/media-probe";
import { readVideoInputSchema, type ReadVideoInput } from "@stanley2058/lilac-coding-tools/schemas";
import { expandTilde, isDeniedPathIn, nodeFileSystemHost } from "@stanley2058/lilac-fs";
import { settlePromiseResult } from "@stanley2058/lilac-utils/runtime-utils";
import type { ToolResultOutput } from "@stanley2058/lilac-tool-results/core-output-normalizer";
import { RESOURCE_MAX_BYTES, type ResourceAccess } from "@stanley2058/lilac-transcript/resource";
import { toolTemporaryDirectory } from "@stanley2058/lilac-utils/core-temporary-files";
import { parseSshCwdTarget } from "../ssh/ssh-cwd";
import { preserveToolPanic } from "@stanley2058/lilac-utils/tool-result-adapters";

const run = promisify(execFile);
const MAX_FRAMES = 32;
const MAX_AUDIO_SECONDS = 60;
const AUDIO_SAMPLE_RATE = 16_000;
const AUDIO_BYTES_PER_SECOND = AUDIO_SAMPLE_RATE * 2;
// Allow room for the WAV container header in addition to mono 16 kHz PCM.
const WAV_OVERHEAD = 128;

type VideoOptions = {
  cwd: string;
  denyPaths: readonly string[];
  resourceOnly: boolean;
  resourceAccess?: ResourceAccess;
  frames: boolean;
  audio: boolean;
  maxPart: number;
  maxTotal: number;
};
const videoInfoSchema = z.object({
  duration: z.number(),
  width: z.number(),
  height: z.number(),
  sourceFps: z.number(),
  hasAudio: z.boolean(),
});
export const videoPageSchema = videoInfoSchema.extend({
  start: z.number(),
  end: z.number(),
  frameCount: z.number(),
  frameTimestamps: z.array(z.number()),
  nextStart: z.number().optional(),
  audioRange: z.tuple([z.number(), z.number()]).optional(),
  omissions: z.array(z.object({ part: z.string(), reason: z.string() })).optional(),
});
type VideoInfo = z.infer<typeof videoInfoSchema>;
type VideoPage = z.infer<typeof videoPageSchema>;
type VideoError = { error: string };
type Media = Extract<ToolResultOutput, { type: "content" }>["value"];

async function materializeVideo(
  input: string,
  options: VideoOptions,
  directory: string,
  signal?: AbortSignal,
): Promise<string | VideoError> {
  if (!options.resourceAccess) return { error: "Resource access is unavailable." };
  const targetDirectory = path.join(directory, "source");
  await fs.mkdir(targetDirectory);
  const result = await options.resourceAccess.materialize(input, {
    targetDirectory,
    maxBytes: RESOURCE_MAX_BYTES,
    signal,
  });
  if (result.isErr()) return { error: result.error.message };
  return result.value.path;
}

async function videoPath(
  input: string,
  options: VideoOptions,
  directory: string,
  signal?: AbortSignal,
): Promise<string | VideoError> {
  if (input.startsWith("resource://")) return materializeVideo(input, options, directory, signal);
  if (options.resourceOnly) return { error: "Restricted sessions require a resource:// URI." };
  if (parseSshCwdTarget(options.cwd).kind === "ssh" || parseSshCwdTarget(input).kind === "ssh")
    return { error: "Use a local video path or a resource:// URI." };
  const denied = options.denyPaths.flatMap((entry) =>
    nodeFileSystemHost.canonicalizeDenyPath(path.resolve(expandTilde(entry))),
  );
  const local = path.resolve(expandTilde(options.cwd), expandTilde(input));
  if (isDeniedPathIn(local, denied)) return { error: "Access denied for this video path." };
  const canonical = await fs.realpath(local);
  if (isDeniedPathIn(canonical, denied)) return { error: "Access denied for this video path." };
  if (!(await fs.stat(canonical)).isFile()) return { error: "Expected a regular video file." };
  return canonical;
}

function frameRate(rate?: string): number {
  const [numerator, denominator] = (rate ?? "").split("/");
  const fps = Number(numerator) / Number(denominator);
  return Number.isFinite(fps) && fps > 0 ? fps : 0;
}

// MPEG program streams may have no packet timestamp for the last few frames.
// Decode a bounded tail to include them in range validation and pagination.
async function mpegDuration(
  source: string,
  origin: number,
  duration: number,
  signal?: AbortSignal,
) {
  const { stdout } = await run(
    "ffprobe",
    [
      ...mediaInputOptions,
      "-threads",
      "2",
      "-select_streams",
      "V:0",
      "-read_intervals",
      `${Math.max(0, origin + duration - 5)}%+10`,
      "-show_entries",
      "frame=best_effort_timestamp_time,duration_time,pkt_duration_time",
      "-of",
      "json",
      "-i",
      source,
    ],
    { signal, timeout: 15_000 },
  );
  const frame = z.object({
    best_effort_timestamp_time: z.coerce.number().optional(),
    duration_time: z.coerce.number().optional(),
    pkt_duration_time: z.coerce.number().optional(),
  });
  const { frames } = z.object({ frames: z.array(frame) }).parse(JSON.parse(stdout));
  let end = origin;
  for (const f of frames) {
    end = (f.best_effort_timestamp_time ?? end) + (f.duration_time ?? f.pkt_duration_time ?? 0);
  }
  return Math.max(duration, microseconds(end - origin) / 1_000_000);
}

async function probe(
  source: string,
  signal?: AbortSignal,
): Promise<(VideoInfo & { videoStart: number; origin: number; seekFrames: boolean }) | VideoError> {
  const { format, video, hasAudio } = await probeMedia(source, signal);
  const duration = format.duration ?? video?.duration;
  const origin = format.start_time ?? 0;
  if (!video?.width || !video.height || !duration)
    return { error: "No playable video stream with a known duration." };
  return {
    duration:
      format.format_name === "mpeg"
        ? await mpegDuration(source, origin, duration, signal)
        : duration,
    width: video.width,
    height: video.height,
    sourceFps: frameRate(video.avg_frame_rate) || frameRate(video.r_frame_rate),
    hasAudio,
    origin,
    // MPEG seeks can land on the next keyframe, past the requested interval.
    seekFrames: format.format_name !== "mpegts" && format.format_name !== "mpeg",
    videoStart: Math.max(0, (video.start_time ?? origin) - origin),
  };
}

type Segment = {
  seekFrames: boolean;
  origin: number;
  source: string;
  directory: string;
  start: number;
  end: number;
  signal?: AbortSignal;
};

async function extract(
  { source, directory, start, signal, seekFrames }: Segment,
  kind: "frames" | "audio",
  args: string[],
) {
  await run(
    "ffmpeg",
    [
      "-nostdin",
      ...mediaInputOptions,
      // Keep both streams on the container timeline, including MPEG-TS offsets.
      "-copyts",
      "-threads",
      "2",
      // Accurate seeking discards the frame still visible when start falls between frames.
      ...(kind === "frames" && seekFrames ? ["-noaccurate_seek", "-ss", String(start)] : []),
      "-i",
      source,
      // Seeking via the video index can discard audio before the first video frame.
      ...(kind === "audio" ? ["-ss", String(start)] : []),
      "-map_metadata",
      "-1",
      "-threads",
      "2",
      ...args,
    ],
    { cwd: directory, signal, timeout: 60_000 },
  );
}

function file(mediaType: string, data: Buffer): Media[number] {
  return { type: "file", mediaType, data: { type: "data", data: data.toString("base64") } };
}

// FFprobe reports stream timestamps in microseconds. Compare the grid at the same precision.
function microseconds(seconds: number): number {
  return Math.round(seconds * 1_000_000);
}

async function sampleFrames(
  segment: Segment,
  videoStart: number,
  fps: number,
  resolution: number,
  audio: boolean,
  options: VideoOptions,
  media: Media,
): Promise<{ frameTimestamps: number[]; remaining: number; end: number } | VideoError> {
  const { start, end, directory, signal } = segment;
  const at = (i: number) => microseconds(start + i / fps);
  let count = 0;
  while (count < MAX_FRAMES && at(count) < microseconds(end)) count++;
  let first = 0;
  while (first < count && at(first) < microseconds(videoStart)) first++;
  const frameTimestamps: number[] = [];
  if (first === count) return { frameTimestamps, end, remaining: options.maxTotal };
  const scale = `scale='if(lt(iw,ih),${resolution},-2)':'if(lt(iw,ih),-2,${resolution})'`;
  // Hold the final frame through any audio tail. The frame count bounds the padded stream.
  await extract(segment, "frames", [
    "-map",
    "0:V:0",
    "-vf",
    `settb=AVTB,setpts=PTS-(${microseconds(segment.origin + start)}),tpad=stop=-1:stop_mode=clone,fps=${fps}:start_time=0:round=up,${scale}`,
    "-frames:v",
    String(count),
    "-q:v",
    "3",
    "-start_number",
    "0",
    "frame-%d.jpg",
  ]);
  const files = new Set(await fs.readdir(directory));
  let remaining = options.maxTotal;
  let pageEnd = start + first / fps;
  for (let i = first; i < count; i++) {
    const timestamp = at(i) / 1_000_000;
    const name = `frame-${i}.jpg`;
    if (!files.has(name)) break;
    const frame = path.join(directory, name);
    const bytes = (await fs.stat(frame)).size;
    if (bytes > options.maxPart || bytes > remaining) break;
    const audioSamples = Math.floor((remaining - bytes - WAV_OVERHEAD) / 2);
    const audioEnd = audio ? start + audioSamples / AUDIO_SAMPLE_RATE : end;
    if (audioEnd <= timestamp) break;
    pageEnd = Math.min(end, start + (i + 1) / fps, audioEnd);
    media.push(file("image/jpeg", await fs.readFile(frame, { signal })));
    remaining -= bytes;
    frameTimestamps.push(timestamp);
  }
  if (pageEnd <= start)
    return {
      error:
        "No frame fits this interval and media budget. Reduce resolution or extend the interval.",
    };
  return {
    frameTimestamps,
    remaining,
    end: pageEnd,
  };
}

async function extractAudio(segment: Segment, maxBytes: number): Promise<Buffer | VideoError> {
  await extract(segment, "audio", [
    "-map",
    "0:a:0",
    "-ac",
    "1",
    "-af",
    `asetpts=PTS-(${segment.origin})/TB,aresample=${AUDIO_SAMPLE_RATE}:async=1:first_pts=0,apad`,
    "-t",
    String(segment.end - segment.start),
    "-c:a",
    "pcm_s16le",
    "audio.wav",
  ]);
  const wav = await fs.readFile(path.join(segment.directory, "audio.wav"), {
    signal: segment.signal,
  });
  if (wav.length > maxBytes)
    return { error: "Audio exceeds the inline media limit. Request a shorter interval." };
  return wav;
}

async function readPage(
  input: ReadVideoInput,
  options: VideoOptions,
  media: Media,
  signal?: AbortSignal,
): Promise<VideoPage | VideoError> {
  const { start = 0, fps = 1, resolution = 512, modalities } = input;
  if (input.end !== undefined && input.end <= start)
    return { error: "end must be greater than start." };
  if (modalities?.includes("frames") && !options.frames)
    return { error: "This model cannot receive frames." };
  if (modalities?.includes("audio") && !options.audio)
    return { error: "This model cannot receive audio." };

  await using directory = await fs.mkdtempDisposable(
    path.join(await toolTemporaryDirectory(), "video-"),
  );
  const source = await videoPath(input.path, options, directory.path, signal);
  if (typeof source !== "string") return source;
  const probed = await probe(source, signal);
  if ("error" in probed) return { error: probed.error };
  const { origin, videoStart, seekFrames, ...info } = probed;
  if (start >= info.duration) return { error: "start must be before the end of the video." };
  const requestedEnd = Math.min(input.end ?? info.duration, info.duration);
  const frames = modalities?.includes("frames") ?? options.frames;
  const audio = (modalities?.includes("audio") ?? options.audio) && info.hasAudio;
  if (!frames && !audio && modalities?.length) return { error: "The video has no audio stream." };
  if (
    frames &&
    (resolution * Math.max(info.width, info.height)) / Math.min(info.width, info.height) > 4096
  )
    return { error: "Reduce resolution so the longer side is at most 4096 pixels." };
  const audioBudget = Math.min(options.maxPart, options.maxTotal) - WAV_OVERHEAD;
  const end = Math.min(
    requestedEnd,
    frames ? start + MAX_FRAMES / fps : requestedEnd,
    audio
      ? start + Math.min(MAX_AUDIO_SECONDS, audioBudget / AUDIO_BYTES_PER_SECOND)
      : requestedEnd,
  );
  if (end <= start) return { error: "The requested interval cannot fit the inline media limits." };
  const segment = { origin, seekFrames, source, directory: directory.path, start, end, signal };
  const sampled = frames
    ? await sampleFrames(segment, videoStart, fps, resolution, audio, options, media)
    : { frameTimestamps: [], end, remaining: options.maxTotal };
  if ("error" in sampled) return sampled;
  const page = {
    ...info,
    start,
    end: sampled.end,
    frameCount: sampled.frameTimestamps.length,
    frameTimestamps: sampled.frameTimestamps,
    ...(sampled.end < requestedEnd ? { nextStart: sampled.end } : {}),
  };
  if (!audio) return page;
  const clip = await extractAudio(
    { ...segment, end: page.end },
    Math.min(sampled.remaining, options.maxPart),
  );
  if ("error" in clip) return clip;
  media.push(file("audio/wav", clip));
  return page;
}

function videoFailure(cause: unknown, signal?: AbortSignal): VideoError {
  if (signal?.aborted) return { error: "Video read cancelled." };
  if (cause instanceof Error && "killed" in cause && cause.killed)
    return { error: "Video processing timed out. Try a shorter interval." };
  return { error: "Unable to read video. Check the path, media format and FFmpeg installation." };
}

export function createReadVideoTool(options: VideoOptions) {
  // Keep binary parts out of the execution event. Only the model output needs them.
  const pages = new WeakMap<VideoPage, Media>();
  const available = [options.frames && "frames", options.audio && "audio"]
    .filter(Boolean)
    .join(", ");
  const limits = [
    options.frames && `${MAX_FRAMES} frames (frameTimestamps order)`,
    options.audio && `${MAX_AUDIO_SECONDS}s audio`,
  ]
    .filter(Boolean)
    .join(" and ");
  const sourceScope = options.resourceOnly
    ? "a retained resource://r1_... video"
    : "a local or retained resource://r1_... video";
  const inputSchema = options.resourceOnly
    ? readVideoInputSchema.extend({
        path: z
          .string()
          .min(1)
          .describe("Retained resource://r1_... URI (no local/SSH paths or resource://t1_...)."),
      })
    : readVideoInputSchema;
  return tool({
    inputSchema,
    description: available
      ? `Inspect ${sourceScope} by time range (available: ${available}). Up to ${limits} per call; resume with start=nextStart. modalities: [] for metadata only.`
      : `Inspect metadata of ${sourceScope} (this model cannot receive frames or audio).`,
    execute: async (input, { abortSignal }): Promise<VideoPage | VideoError> => {
      const media: Media = [];
      const result = await settlePromiseResult(() => readPage(input, options, media, abortSignal));
      if (result.kind === "panic") return preserveToolPanic(result.panic);
      if (result.kind === "failure") return videoFailure(result.restoreCause(), abortSignal);
      const page = result.value;
      if ("error" in page) return page;
      pages.set(page, media);
      return page;
    },
    toModelOutput: ({ output }): ToolResultOutput => {
      if ("error" in output) return { type: "error-text", value: output.error };
      const media = pages.get(output);
      if (!media) return { type: "error-text", value: "Video data is no longer available." };
      // Gemini 2.5 turns each text part into a separate function response for the same call.
      const metadata: VideoPage = {
        ...output,
        ...(media.length > output.frameCount ? { audioRange: [output.start, output.end] } : {}),
      };
      return {
        type: "content",
        value: [{ type: "text", text: JSON.stringify(metadata) }, ...media],
      };
    },
  });
}
