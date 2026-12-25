import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { env, errorMessage, getModelProviders } from "@stanley2058/lilac-utils";
import {
  DefinedServerTool,
  defineServerTool,
  type RequestContext,
  type ServerToolCallOptions,
} from "@stanley2058/lilac-surface-contracts/server-tool";
import {
  serverToolFailure,
  type ServerToolFailure,
  type ServerToolResult,
} from "@stanley2058/lilac-plugin-runtime";
import { Panic, Result, type Result as ResultType } from "better-result";
import { preserveToolPanic } from "@stanley2058/lilac-utils/tool-result-adapters";

function settleCapturedError<T, E>(
  result: ResultType<T, { readonly cause: Error | Panic }>,
  resolve: (cause: Error | Panic) => E,
): ResultType<T, E> {
  return result.mapError(({ cause }) => resolve(cause));
}

async function settleCapturedPromise<T, E>(
  result: Promise<ResultType<T, { readonly cause: Error | Panic }>>,
  resolve: (cause: Error | Panic) => E,
): Promise<ResultType<T, E>> {
  return settleCapturedError(await result, resolve);
}

function captureGenerateFailure(cause: unknown): { readonly cause: Error | Panic } {
  if (Panic.is(cause)) return { cause };
  if (cause instanceof Error) return { cause };
  return { cause: new Error("Unknown image generation failure", { cause }) };
}
import { experimental_generateVideo as generateVideo, type GenerateVideoPrompt } from "ai";
import { fileTypeFromBuffer } from "file-type";
import fs from "node:fs/promises";
import { dirname, extname } from "node:path";
import { z } from "zod";
import {
  imageScriptInputSchema,
  imageScriptDescription,
  configuredImageProviders,
  runImageScript,
} from "./image-script";
import {
  formatToolPathForRequestContext,
  inferExtensionFromMimeType,
  inferMimeTypeFromFilename,
  resolveToolPathForRequestContext,
} from "@stanley2058/lilac-fs/attachment-utils";

function generateFailure(kind: ServerToolFailure["kind"], message: string): ServerToolFailure {
  return serverToolFailure({
    kind,
    code: `generate_${kind}`,
    message,
    retryable: kind === "unavailable" || kind === "timeout",
  });
}

const GROK_VIDEO_MODEL_ID = "grok-imagine-video";

const GROK_VIDEO_ALLOWED_ASPECT_RATIOS = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
] as const;
const GROK_VIDEO_ALLOWED_RESOLUTIONS = ["1280x720", "854x480", "640x480"] as const;
const VIDEO_GENERATE_DESCRIPTION =
  "Generate a video with a configured provider and write it to a local file (appends extension if omitted; never overwrites existing files, adding ' (1)' suffixes; restricted sessions are limited to their private /tmp directory).";
export const videoGenerateInputSchema = z.object({
  path: z
    .string()
    .min(1)
    .describe(
      "Output file path relative to request cwd (restricted sessions are limited to their private /tmp directory). Extension inferred if omitted; existing files are never overwritten.",
    ),

  prompt: z.string().min(1).describe("Text prompt describing the video to generate."),

  inputImage: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional local image path (relative to cwd; not resource://; restricted sessions: /tmp only) for image-to-video generation.",
    ),

  model: z
    .string()
    .min(1)
    .optional()
    .describe("Video model ID. Omit to pick the first configured model in fallback order."),

  aspectRatio: z
    .string()
    .regex(/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/)
    .optional()
    .describe(
      `Optional W:H aspect ratio (for grok-imagine-video: ${GROK_VIDEO_ALLOWED_ASPECT_RATIOS.join(", ")}).`,
    ),

  resolution: z
    .string()
    .regex(/^\d+x\d+$/)
    .optional()
    .describe(
      `Optional WxH resolution (for grok-imagine-video: ${GROK_VIDEO_ALLOWED_RESOLUTIONS.join(", ")}).`,
    ),

  duration: z.coerce
    .number()
    .int()
    .min(1)
    .max(15)
    .optional()
    .describe("Optional duration in seconds (for grok-imagine-video: 1-15)."),
});

type VideoGenerateInput = z.infer<typeof videoGenerateInputSchema>;

type VideoModelObject = Exclude<Parameters<typeof generateVideo>[0]["model"], string>;
function isOneOf<const T extends readonly string[]>(allowed: T, value: string): value is T[number] {
  return (allowed as readonly string[]).includes(value);
}

function validateGrokVideoInput(input: VideoGenerateInput): ResultType<void, ServerToolFailure> {
  if (input.aspectRatio && !isOneOf(GROK_VIDEO_ALLOWED_ASPECT_RATIOS, input.aspectRatio)) {
    return Result.err(
      generateFailure(
        "usage",
        `Unsupported aspectRatio '${input.aspectRatio}' for grok-imagine-video. Allowed: ${GROK_VIDEO_ALLOWED_ASPECT_RATIOS.join(", ")}.`,
      ),
    );
  }

  if (input.resolution && !isOneOf(GROK_VIDEO_ALLOWED_RESOLUTIONS, input.resolution)) {
    return Result.err(
      generateFailure(
        "usage",
        `Unsupported resolution '${input.resolution}' for grok-imagine-video. Allowed: ${GROK_VIDEO_ALLOWED_RESOLUTIONS.join(", ")}.`,
      ),
    );
  }
  return Result.ok(undefined);
}

function resolveGrokVideoModel(): VideoModelObject | undefined {
  const { apiKey, baseUrl } = env.providers.xai;
  if (!apiKey?.trim() && !baseUrl?.trim()) return undefined;
  const xaiProvider = getModelProviders().xai;
  if (!xaiProvider || !("video" in xaiProvider)) return undefined;
  const createVideoModel = xaiProvider.video;
  if (typeof createVideoModel !== "function") return undefined;
  return createVideoModel(GROK_VIDEO_MODEL_ID) as VideoModelObject;
}

function selectVideoModel(
  requested: string | undefined,
): ResultType<VideoModelObject, ServerToolFailure> {
  const model = resolveGrokVideoModel();
  if (model && (!requested || requested === GROK_VIDEO_MODEL_ID)) return Result.ok(model);
  return Result.err(
    generateFailure(
      "unavailable",
      requested
        ? `Requested model '${requested}' is not available for video generation (configured: ${model ? GROK_VIDEO_MODEL_ID : "none"}).`
        : "No video generation models are configured. Configure at least one provider for video generation.",
    ),
  );
}

function looksLikeSvg(bytes: Buffer): boolean {
  const prefix = bytes.subarray(0, 1024).toString("utf8").trimStart().toLowerCase();
  return prefix.startsWith("<svg") || prefix.startsWith("<?xml");
}

async function readImageDataFromPath(
  path: string,
  displayPath = path,
): Promise<ResultType<Buffer, ServerToolFailure>> {
  const read = await settleCapturedPromise(
    Result.tryPromise({
      try: () => fs.readFile(path),
      catch: captureGenerateFailure,
    }),
    (cause) => {
      if (Panic.is(cause)) return preserveToolPanic(cause);
      return generateFailure(
        typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT"
          ? "not_found"
          : "unavailable",
        errorMessage(cause),
      );
    },
  );
  return Result.gen(async function* () {
    const bytes = yield* read;
    const typeFromBytes = yield* Result.await(
      settleCapturedPromise(
        Result.tryPromise({
          try: () => fileTypeFromBuffer(bytes),
          catch: captureGenerateFailure,
        }),
        (cause) => {
          if (Panic.is(cause)) return preserveToolPanic(cause);
          return generateFailure("unavailable", errorMessage(cause));
        },
      ),
    );

    if (typeFromBytes?.mime?.startsWith("image/")) {
      return Result.ok(bytes);
    }

    const mimeFromExtension = inferMimeTypeFromFilename(path);
    if (mimeFromExtension === "image/svg+xml" && looksLikeSvg(bytes)) {
      return Result.ok(bytes);
    }

    return Result.err(
      generateFailure("usage", `Input file '${displayPath}' is not a valid image file.`),
    );
  });
}

export async function buildVideoGenerationPrompt(
  cwd: string,
  input: {
    prompt: string;
    inputImage?: string;
  },
  context?: RequestContext,
): Promise<ResultType<GenerateVideoPrompt, ServerToolFailure>> {
  if (!input.inputImage) {
    return Result.ok(input.prompt);
  }

  return Result.gen(async function* () {
    const resolvedImage = yield* settleCapturedError(
      Result.try({
        try: () =>
          resolveToolPathForRequestContext({
            cwd,
            inputPath: input.inputImage!,
            context,
          }),
        catch: captureGenerateFailure,
      }),
      (cause) => {
        if (Panic.is(cause)) return preserveToolPanic(cause);
        return generateFailure("denied", errorMessage(cause));
      },
    );
    const image = yield* Result.await(
      readImageDataFromPath(
        resolvedImage,
        formatToolPathForRequestContext({ path: resolvedImage, context }),
      ),
    );
    return Result.ok({ text: input.prompt, image });
  });
}

async function writeFileWithUniqueName(
  targetPath: string,
  bytes: Uint8Array,
): Promise<ResultType<string, ServerToolFailure>> {
  const ext = extname(targetPath);
  const base = ext ? targetPath.slice(0, -ext.length) : targetPath;

  for (let i = 0; i < 10_000; i++) {
    const candidate = i === 0 ? targetPath : `${base} (${i})${ext}`;
    {
      const attempt = await Result.tryPromise({
        try: async () => {
          await fs.writeFile(candidate, bytes, { flag: "wx" });
          return Result.ok(candidate);
        },
        catch: captureError,
      });

      if (attempt.isErr()) {
        const error = attempt.error.cause;
        if (Panic.is(error)) return preserveToolPanic(error);
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? (error.code as string | undefined)
            : undefined;
        if (code === "EEXIST") {
          continue;
        }
        return Result.err(generateFailure("unavailable", errorMessage(error)));
      }
      return attempt.value;
    }
  }

  return Result.err(
    generateFailure("conflict", `Failed to find an available filename for: ${targetPath}`),
  );
}

export class Generate extends DefinedServerTool {
  protected readonly tool = defineServerTool({
    id: "generate",
    callables: ({ callable }) => ({
      "generate.image": callable({
        name: "Generate Image",
        description: imageScriptDescription(),
        inputSchema: imageScriptInputSchema,
        validation: "zod",
        primaryPositional: "code",
        catalog: () => {
          const providers = configuredImageProviders();
          if (Object.keys(providers).length === 0) return false;
          return { description: imageScriptDescription(providers) };
        },
        run: (input, opts) => runImageScript(input, opts),
      }),
      "generate.video": callable({
        name: "Generate Video",
        description: VIDEO_GENERATE_DESCRIPTION,
        inputSchema: videoGenerateInputSchema,
        validation: "zod",
        catalog: () => {
          if (!resolveGrokVideoModel()) return false;
          return {
            description: `${VIDEO_GENERATE_DESCRIPTION} Available models: ${GROK_VIDEO_MODEL_ID}.`,
          };
        },
        run: (input, opts) => this.callGenerateVideo(input, opts),
      }),
    }),
  });

  private async callGenerateVideo(
    payload: VideoGenerateInput,
    opts?: ServerToolCallOptions,
  ): Promise<ServerToolResult> {
    return Result.gen(
      async function* (this: Generate) {
        const model = yield* selectVideoModel(payload.model);
        yield* validateGrokVideoInput(payload);

        const cwd = opts?.context?.cwd ?? process.cwd();
        const resolvedTarget = yield* settleCapturedError(
          Result.try({
            try: () =>
              resolveToolPathForRequestContext({
                cwd,
                inputPath: payload.path,
                context: opts?.context,
              }),
            catch: captureGenerateFailure,
          }),
          (cause) => {
            if (Panic.is(cause)) return preserveToolPanic(cause);
            return generateFailure("denied", errorMessage(cause));
          },
        );

        const prompt = yield* Result.await(
          buildVideoGenerationPrompt(
            cwd,
            {
              prompt: payload.prompt,
              inputImage: payload.inputImage,
            },
            opts?.context,
          ),
        );

        const res = yield* Result.await(
          settleCapturedPromise(
            Result.tryPromise({
              try: () =>
                generateVideo({
                  model,
                  prompt,
                  abortSignal: opts?.signal,
                  aspectRatio: payload.aspectRatio as `${number}:${number}` | undefined,
                  resolution: payload.resolution as `${number}x${number}` | undefined,
                  duration: payload.duration,
                }),
              catch: captureGenerateFailure,
            }),
            (cause) => {
              if (Panic.is(cause)) return preserveToolPanic(cause);
              return generateFailure(
                opts?.signal?.aborted ? "cancelled" : "unavailable",
                errorMessage(cause),
              );
            },
          ),
        );

        const video = res.video;
        const originalExt = extname(resolvedTarget);
        const inferredExt = inferExtensionFromMimeType(video.mediaType) || ".mp4";
        const targetWithExt =
          originalExt.length > 0 ? resolvedTarget : `${resolvedTarget}${inferredExt}`;
        yield* Result.await(
          settleCapturedPromise(
            Result.tryPromise({
              try: () => fs.mkdir(dirname(targetWithExt), { recursive: true }),
              catch: captureGenerateFailure,
            }),
            (cause) => {
              if (Panic.is(cause)) return preserveToolPanic(cause);
              return generateFailure("unavailable", errorMessage(cause));
            },
          ),
        );
        const outPath = yield* Result.await(
          writeFileWithUniqueName(targetWithExt, video.uint8Array),
        );

        return Result.ok({
          ok: true as const,
          path: formatToolPathForRequestContext({ path: outPath, context: opts?.context }),
          bytes: video.uint8Array.byteLength,
          mimeType: video.mediaType,
          model: GROK_VIDEO_MODEL_ID,
          warnings: res.warnings,
          providerMetadata: res.providerMetadata,
        });
      }.bind(this),
    );
  }
}
