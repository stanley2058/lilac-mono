export const MAX_IMAGE_PIXELS = 40_000_000;

export function isHeic(mediaType: string | undefined): boolean {
  return /^image\/hei[cf](?:-sequence)?$/u.test(mediaType ?? "");
}

// Bun on Linux can lack an HEIC decoder. Request only the primary still because ImageMagick
// can decode a sequence frame before checking its pixel cache limit.
export async function decodeHeic(source: Uint8Array): Promise<Uint8Array | null> {
  // ImageMagick spills at the area threshold. Disabling disk makes it a hard pixel limit.
  const limits = [
    "-limit",
    "area",
    String(MAX_IMAGE_PIXELS + 1),
    "-limit",
    "memory",
    "2GiB",
    "-limit",
    "map",
    "0",
    "-limit",
    "disk",
    "0",
    "-limit",
    "thread",
    "2",
  ];
  const child = Bun.spawn(
    [
      "magick",
      ...limits,
      "-define",
      "heic:primary-image=true",
      "heic:-[0]",
      "-auto-orient",
      "-strip",
      "-depth",
      "8",
      "png:-",
    ],
    { stdin: source, stdout: "pipe", stderr: "ignore", timeout: 15_000, killSignal: "SIGKILL" },
  );
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of child.stdout) {
    size += chunk.byteLength;
    // Allow four channels plus PNG framing. Bun's maxBuffer can overshoot on piped output.
    if (size > MAX_IMAGE_PIXELS * 5) {
      child.kill("SIGKILL");
      await child.exited;
      return null;
    }
    chunks.push(chunk);
  }
  return (await child.exited) === 0 ? Buffer.concat(chunks, size) : null;
}
