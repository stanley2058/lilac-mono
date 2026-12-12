import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "better-result";
import { readVideoInputSchema, type ReadVideoInput } from "@stanley2058/lilac-coding-tools/schemas";
import { RESOURCE_MAX_BYTES, type ResourceAccess } from "../../src/resource";
import { fsTool } from "../../src/tools/fs/fs";

let root: string;
const source = "clip.mp4";
const uri = "resource://r1_00000000000000000000000000000000";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lilac-test-video-"));
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=red:s=160x90:r=10:d=0.2",
    "-f",
    "lavfi",
    "-i",
    "color=blue:s=160x90:r=10:d=3.8",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=880:duration=4",
    "-filter_complex",
    "[0:v][1:v]concat=n=2:v=1:a=0[vid]",
    "-map",
    "[vid]",
    "-map",
    "2:a",
    "-c:v",
    "mpeg4",
    "-c:a",
    "aac",
    join(root, source),
  ]);
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-i",
    join(root, source),
    "-an",
    "-c:v",
    "copy",
    join(root, "silent.mp4"),
  ]);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function read(
  params: Partial<ReadVideoInput>,
  options: Parameters<typeof fsTool>[1] = {},
  abortSignal?: AbortSignal,
) {
  const video = fsTool(root, {
    readFileDirectAudioSupported: true,
    readFileDirectImageSupported: true,
    ...options,
  }).read_video;
  const input = readVideoInputSchema.parse({ path: source, ...params });
  const toolCallId = "video-call";
  const output = await video.execute!(input, {
    toolCallId,
    messages: [],
    context: {},
    abortSignal,
  });
  if (Symbol.asyncIterator in output) throw new Error("Unexpected stream");
  const model = await video.toModelOutput!({ toolCallId, input, output });
  if ("error" in output) {
    expect(model).toEqual({ type: "error-text", value: output.error });
    return { error: output.error };
  }
  if (model.type !== "content") throw new Error("Expected video content");
  const metadata = model.value[0];
  if (metadata?.type !== "text") throw new Error("Expected video metadata");
  expect(model.value.filter((part) => part.type === "text")).toHaveLength(1);
  const details = JSON.parse(metadata.text);
  expect(details).toMatchObject(output);
  const files = model.value.flatMap((part) => {
    if (part.type !== "file" || part.data.type !== "data" || typeof part.data.data !== "string")
      return [];
    return [{ mime: part.mediaType, data: Buffer.from(part.data.data, "base64") }];
  });
  return { output, details, files };
}

test("probes metadata without attaching media", async () => {
  const { output, files } = await read({ modalities: [] });
  expect(output).toEqual({
    duration: 4,
    width: 160,
    height: 90,
    sourceFps: 10,
    hasAudio: true,
    start: 0,
    end: 4,
    frameCount: 0,
    frameTimestamps: [],
  });
  expect(files).toEqual([]);
  const textOnly = { readFileDirectImageSupported: false, readFileDirectAudioSupported: false };
  expect((await read({}, textOnly)).output).toEqual(output);
  expect((await read({ modalities: ["frames"] }, textOnly)).error).toContain(
    "cannot receive frames",
  );
});

test("returns the frame visible at each timestamp and the matching mono WAV", async () => {
  const { output, files, details } = await read({ end: 2, resolution: 72 });
  expect(output).toMatchObject({ frameCount: 2, start: 0, end: 2 });
  expect(details).toMatchObject({ frameTimestamps: [0, 1], audioRange: [0, 2] });
  expect(files?.map((f) => f.mime)).toEqual(["image/jpeg", "image/jpeg", "audio/wav"]);
  const frames = files!
    .slice(0, 2)
    .map(({ data }) =>
      execFileSync(
        "ffmpeg",
        ["-v", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
        { input: data },
      ),
    );
  expect(frames[0]?.length).toBe(128 * 72 * 3);
  expect(frames[0]?.[0]).toBeGreaterThan(230);
  expect(frames[1]?.[2]).toBeGreaterThan(230);
  const between = await read({ start: 0.15, end: 0.18, resolution: 72, modalities: ["frames"] });
  expect(between.files).toEqual(files!.slice(0, 1));
  const audio = files![2]!.data;
  expect(audio.toString("ascii", 0, 4)).toBe("RIFF");
  expect(audio.readUInt32LE(24)).toBe(16000);
  expect(audio.readUInt32LE(audio.indexOf("data") + 4)).toBe(64000);
});

function offsetClip(path: string, offset: number, delayed: "video" | "audio") {
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-itsoffset",
    String(offset),
    "-i",
    join(root, source),
    "-i",
    join(root, source),
    "-map",
    delayed === "video" ? "0:v" : "1:v",
    "-map",
    delayed === "audio" ? "0:a" : "1:a",
    ...(path.endsWith(".ts") ? ["-c:v", "mpeg2video", "-c:a", "mp2"] : ["-c", "copy"]),
    join(root, path),
  ]);
}

function hasSignal(wav: Buffer) {
  return wav.subarray(wav.indexOf("data") + 8).some((byte) => byte !== 0);
}

test("keeps early audio and includes a delayed frame only on the requested grid", async () => {
  const path = "offset.mp4";
  offsetClip(path, 0.8, "video");
  const early = await read({ path, start: 0.2, end: 0.8, fps: 5 });
  expect(early.details).toMatchObject({
    frameCount: 0,
    frameTimestamps: [],
    audioRange: [0.2, 0.8],
  });
  expect(early.files?.map((file) => file.mime)).toEqual(["audio/wav"]);
  expect(hasSignal(early.files![0]!.data)).toBe(true);
  const crossing = await read({ path, start: 0.2, end: 0.9, fps: 5 });
  expect(crossing.details).toMatchObject({
    frameCount: 1,
    frameTimestamps: [0.8],
    audioRange: [0.2, 0.9],
  });
});

test("aligns both streams to the nonzero MPEG-TS container start", async () => {
  const path = "delayed-audio.ts";
  offsetClip(path, 2, "audio");
  const early = await read({ path, end: 0.1, modalities: ["audio"] });
  const later = await read({ path, start: 3, end: 3.1, modalities: ["audio"] });
  expect(hasSignal(early.files![0]!.data)).toBe(false);
  expect(hasSignal(later.files![0]!.data)).toBe(true);

  offsetClip("delayed-video.ts", 2, "video");
  const frames = await read({
    path: "delayed-video.ts",
    end: 2.2,
    fps: 10,
    modalities: ["frames"],
    resolution: 48,
  });
  expect(frames.output?.frameTimestamps).toEqual([2.1]);
  const rgb = execFileSync(
    "ffmpeg",
    ["-v", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
    { input: frames.files![0]!.data },
  );
  expect(rgb[0]).toBeGreaterThan(230);
});

test("MPEG-TS reads keep the frame before a keyframe and the final partial frame", async () => {
  const path = "colors.ts";
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=red:s=160x90:r=10:d=1",
    "-f",
    "lavfi",
    "-i",
    "color=blue:s=160x90:r=10:d=2",
    "-filter_complex",
    "[0:v][1:v]concat=n=2:v=1:a=0[vid]",
    "-map",
    "[vid]",
    "-c:v",
    "mpeg2video",
    join(root, path),
  ]);
  for (const [start, channel] of [
    [0.85, 0],
    [2.95, 2],
  ] as const) {
    const frame = await read({ path, start, end: start + 0.02, resolution: 48 });
    expect(frame.output?.frameTimestamps).toEqual([start]);
    const rgb = execFileSync(
      "ffmpeg",
      ["-v", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
      { input: frame.files![0]!.data },
    );
    expect(rgb[channel]).toBeGreaterThan(230);
  }
});

test("MPEG program streams include decoded frames beyond the reported duration", async () => {
  const path = "tail.mpg";
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=red:s=128x96:r=25:d=3",
    "-c:v",
    "mpeg2video",
    "-f",
    "mpeg",
    join(root, path),
  ]);
  const tail = await read({ path, start: 2.95, resolution: 48 });
  expect(tail.output?.duration).toBeCloseTo(3, 5);
  expect(tail.output?.frameTimestamps).toEqual([2.95]);
  expect(tail.files?.[0]?.mime).toBe("image/jpeg");
});

test("read keeps mixed and chained Ogg out of audio-only input", async () => {
  for (const mixed of [false, true]) {
    const path = mixed ? "mixed.ogg" : "tone.ogg";
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-i",
      join(root, source),
      "-map",
      "0:a",
      ...(mixed ? ["-map", "0:v"] : []),
      "-c:a",
      "libvorbis",
      "-c:v",
      "libtheora",
      join(root, path),
    ]);
  }
  const tone = await readFile(join(root, "tone.ogg"));
  const mixed = await readFile(join(root, "mixed.ogg"));
  await writeFile(join(root, "chained.ogg"), Buffer.concat([tone, mixed]));
  const reader = fsTool(root, { readFileDirectAudioSupported: true }).read;
  for (const path of ["tone.ogg", "mixed.ogg", "chained.ogg"]) {
    const toolCallId = path;
    const input = { path };
    const output = await reader.execute!(input, { toolCallId, messages: [], context: {} });
    if (Symbol.asyncIterator in output) throw new Error("Unexpected stream");
    const result = await reader.toModelOutput!({ toolCallId, input, output });
    expect(result.type).toBe(path === "tone.ogg" ? "content" : "error-text");
  }
});

test("holds the last frame through an audio tail, including when resuming there", async () => {
  for (const path of ["tail.mp4", "tail.mkv"]) {
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-t",
      "0.1",
      "-i",
      join(root, source),
      "-i",
      join(root, source),
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-c",
      "copy",
      join(root, path),
    ]);
    const first = await read({ path, fps: 10, resolution: 48 });
    expect(first.output?.nextStart).toBe(3.2);
    const tail = await read({ path, start: first.output!.nextStart, fps: 10, resolution: 48 });
    expect(tail.output?.end).toBeGreaterThanOrEqual(4);
    expect(tail.output?.nextStart).toBeUndefined();
    expect(tail.files?.[0]).toEqual(first.files?.[0]);
    expect(tail.files?.at(-1)?.mime).toBe("audio/wav");
  }
});

test("paginates on the sampling grid, defaults to frames on image-only models and handles silent clips", async () => {
  const { output, files } = await read(
    { fps: 10, resolution: 48 },
    { readFileDirectAudioSupported: false },
  );
  expect(output).toMatchObject({ frameCount: 32, end: 3.2, nextStart: 3.2 });
  expect(files?.length).toBe(32);
  const next = await read({
    path: "silent.mp4",
    start: output!.nextStart,
    fps: 10,
    resolution: 48,
  });
  expect(next.output).toMatchObject({ hasAudio: false, start: 3.2, end: 4, frameCount: 8 });
  expect(next.output?.nextStart).toBeUndefined();
  expect(next.files?.length).toBe(8);
  expect((await read({ path: "silent.mp4", modalities: ["audio"] })).error).toContain("no audio");
  expect(
    (await read({ modalities: ["audio"] }, { readFileDirectAudioSupported: false })).error,
  ).toContain("cannot receive audio");
});

test("respects per-part and total byte limits and supports fractional frame rates", async () => {
  const frames = await read({ fps: 0.5, resolution: 64, modalities: ["frames"] });
  expect(frames.details.frameTimestamps).toEqual([0, 2]);
  const budget = frames.files![0]!.data.length;
  const limited = await read(
    { fps: 0.5, resolution: 64, modalities: ["frames"] },
    { maxInlineMediaBytesTotal: budget },
  );
  expect(limited.output).toMatchObject({ frameCount: 1, nextStart: 2, end: 2 });
  const audio = await read(
    { start: 1, modalities: ["audio"] },
    { maxInlineMediaBytesPerPart: 32128 },
  );
  expect(audio.output).toMatchObject({ start: 1, end: 2, nextStart: 2, frameCount: 0 });
  expect(audio.files![0]!.data.length).toBeLessThanOrEqual(32128);
});

test("shortens audio to fit a mixed page after measuring the first frame", async () => {
  const limit = 16 * 1024;
  const options = { maxInlineMediaBytesTotal: limit };
  const first = await read({}, options);
  expect(first.output?.frameCount).toBe(1);
  expect(first.output?.end).toBeGreaterThan(0);
  expect(first.output?.nextStart).toBe(first.output!.end);
  expect(first.files?.map((file) => file.mime)).toEqual(["image/jpeg", "audio/wav"]);
  expect(first.files!.reduce((sum, file) => sum + file.data.length, 0)).toBeLessThanOrEqual(limit);
  const next = await read({ start: first.output!.nextStart }, options);
  expect(next.output?.end).toBeGreaterThan(first.output!.end);
});

test("caps audio-only reads at 60 seconds", async () => {
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=s=32x32:r=1:d=62",
    "-f",
    "lavfi",
    "-i",
    "sine=duration=62:sample_rate=8000",
    "-c:v",
    "mpeg4",
    "-c:a",
    "aac",
    join(root, "long.mp4"),
  ]);
  const audio = await read({ path: "long.mp4" }, { readFileDirectImageSupported: false });
  expect(audio.output).toMatchObject({ end: 60, nextStart: 60, frameCount: 0 });
  expect(audio.files?.map((f) => f.mime)).toEqual(["audio/wav"]);
});

test("uses scoped resource materialization in restricted mode and removes its temporary copy", async () => {
  let temporary = "";
  const resourceAccess: ResourceAccess = {
    describe() {
      throw new Error("unexpected describe");
    },
    async open() {
      throw new Error("unexpected open");
    },
    async materialize(id, options) {
      expect(id).toBe(uri);
      expect(options.maxBytes).toBe(RESOURCE_MAX_BYTES);
      temporary = join(options.targetDirectory, source);
      await copyFile(join(root, source), temporary);
      return Result.ok({ uri, path: temporary, filename: source, bytes: 1, sha256: "unused" });
    },
  };
  const result = await read(
    { path: uri, start: 1, end: 2 },
    { artifactOnly: true, resourceAccess },
  );
  expect(result.output).toMatchObject({ frameCount: 1, hasAudio: true });
  expect(await Bun.file(temporary).exists()).toBe(false);
  expect((await read({}, { artifactOnly: true })).error).toContain("resource://");
  expect((await read({ path: uri })).error).toContain("unavailable");
});

test("rejects protected files, external references, invalid intervals and cancelled reads", async () => {
  await symlink(join(root, source), join(root, "alias.mp4"));
  expect((await read({ path: "alias.mp4" }, { denyPaths: [join(root, source)] })).error).toContain(
    "denied",
  );
  await writeFile(join(root, "list.txt"), "ffconcat version 1.0\nfile clip.mp4\n");
  expect((await read({ path: "list.txt" })).error).toBeDefined();
  expect((await read({ path: "https://example.org/movie.mp4" })).error).toContain("local");
  expect((await read({ start: 1, end: 1 })).error).toContain("greater");
  expect((await read({ start: 5 })).error).toContain("before");
  expect((await read({}, {}, AbortSignal.abort())).error).toContain("cancelled");
  expect(readVideoInputSchema.safeParse({ path: source, fps: 0 }).success).toBe(false);
});
