import { Result, TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

import { createCodexOAuthAuthorization } from "../codex-provider-auth";
import { env } from "../env";
import { captureError } from "../error-capture";
import { errorMessage } from "../runtime-utils";
import { preserveToolPanic } from "../tool-result-adapters";

/** Prices are in USD per 1M tokens. */
export type ListedModel = {
  id: string;
  name?: string;
  released?: string;
  context?: number;
  output?: number;
  reasoning?: string[];
  price?: { input: number; output: number };
};

export type ProviderListing = { provider: string } & (
  | { models: ListedModel[] }
  | { skipped: string }
);

// Codex only lists the models that the named client version supports.
const CODEX_CLIENT_VERSION = "0.180.0";

const perMillion = z
  .string()
  .trim()
  .min(1)
  .transform((price) => Number((Number(price) * 1_000_000).toFixed(6)))
  .pipe(z.number());
const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const unixDay = z
  .number()
  .transform((seconds) => new Date(seconds * 1000))
  .pipe(z.date())
  .transform(isoDay);

class ListingUnavailable extends TaggedError("ListingUnavailable")<{ message: string }> {}

type Listed = Promise<ResultType<ListedModel[], ListingUnavailable>>;

function unavailable(message: string) {
  return Result.err(new ListingUnavailable({ message }));
}

function decodeListing<T>(schema: z.ZodType<T>, body: unknown): ResultType<T, ListingUnavailable> {
  const decoded = schema.safeParse(body);
  if (decoded.success) return Result.ok(decoded.data);
  const [issue] = decoded.error.issues;
  return unavailable(`unexpected response at ${issue?.path.join(".")}: ${issue?.message}`);
}

async function getJson<T>(
  schema: z.ZodType<T>,
  url: string,
  headers: Record<string, string> = {},
): Promise<ResultType<T, ListingUnavailable>> {
  const { host } = new URL(url);
  return Result.gen(async function* () {
    const response = yield* Result.await(
      Result.tryPromise({
        try: () => fetch(url, { headers, signal: AbortSignal.timeout(30_000) }),
        catch: (error) => new ListingUnavailable({ message: errorMessage(error) }),
      }),
    );
    if (!response.ok) return unavailable(`${host} returned ${response.status}`);
    const body: unknown = yield* Result.await(
      Result.tryPromise({
        try: async () => response.json(),
        // The parse error can quote the response, which may be account-specific.
        catch: () => new ListingUnavailable({ message: `${host} returned invalid JSON` }),
      }),
    );
    return decodeListing(schema, body);
  });
}

async function codex(): Listed {
  const attempted = await Result.tryPromise({
    try: async () => createCodexOAuthAuthorization()(),
    catch: (cause) => captureError(cause),
  });
  const authorized = attempted.mapError(
    ({ cause }) => new ListingUnavailable({ message: errorMessage(preserveToolPanic(cause)) }),
  );
  if (authorized.isErr()) return Result.err(authorized.error);
  const listing = await getJson(
    z.object({
      models: z
        .array(
          z.object({
            slug: z.string(),
            display_name: z.string(),
            visibility: z.string(),
            context_window: z.number().nullish(),
            supported_reasoning_levels: z.array(z.object({ effort: z.string() })),
          }),
        )
        .min(1),
    }),
    `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`,
    authorized.value,
  );
  return listing.map(({ models }) =>
    models
      .filter((model) => model.visibility === "list")
      .map((model) => ({
        id: model.slug,
        name: model.display_name,
        context: model.context_window ?? undefined,
        reasoning: model.supported_reasoning_levels.map((level) => level.effort),
      })),
  );
}

async function openai(): Listed {
  const key = env.providers.openai.apiKey;
  if (!key) return unavailable("OPENAI_API_KEY is not set");
  const listing = await getJson(
    z.object({ data: z.array(z.object({ id: z.string(), created: unixDay })).min(1) }),
    "https://api.openai.com/v1/models",
    { authorization: `Bearer ${key}` },
  );
  return listing.map(({ data }) =>
    data.map((model) => ({ id: model.id, released: model.created })),
  );
}

async function anthropic(): Listed {
  const key = env.providers.anthropic.apiKey;
  if (!key) return unavailable("ANTHROPIC_API_KEY is not set");
  const listing = await getJson(
    z.object({
      data: z
        .array(
          z.object({
            id: z.string(),
            display_name: z.string(),
            created_at: z
              .string()
              .transform((date) => new Date(date))
              .pipe(z.date())
              .transform(isoDay),
            max_input_tokens: z.number().nullish(),
            max_tokens: z.number().nullish(),
          }),
        )
        .min(1),
    }),
    "https://api.anthropic.com/v1/models?limit=1000",
    {
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
    },
  );
  return listing.map(({ data }) =>
    data.map((model) => ({
      id: model.id,
      name: model.display_name,
      released: model.created_at,
      context: model.max_input_tokens ?? undefined,
      output: model.max_tokens ?? undefined,
    })),
  );
}

async function google(): Listed {
  const key = env.providers.google.apiKey;
  if (!key) return unavailable("GEMINI_API_KEY is not set");
  const listing = await getJson(
    z.object({
      models: z
        .array(
          z.object({
            name: z.string(),
            displayName: z.string().optional(),
            inputTokenLimit: z.number().optional(),
            outputTokenLimit: z.number().optional(),
            supportedGenerationMethods: z.array(z.string()).default([]),
          }),
        )
        .min(1),
    }),
    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
    {
      "x-goog-api-key": key,
    },
  );
  return listing.map(({ models }) =>
    models
      .filter((model) => model.supportedGenerationMethods.includes("generateContent"))
      .map((model) => ({
        id: model.name.replace(/^models\//, ""),
        name: model.displayName,
        context: model.inputTokenLimit,
        output: model.outputTokenLimit,
      })),
  );
}

async function xai(): Listed {
  const key = env.providers.xai.apiKey;
  if (!key) return unavailable("XAI_API_KEY is not set");
  const listing = await getJson(
    z.object({
      models: z
        .array(
          z.object({
            id: z.string(),
            created: unixDay,
            context_length: z.number().nullish(),
            prompt_text_token_price: z.number().nullish(),
            completion_text_token_price: z.number().nullish(),
          }),
        )
        .min(1),
    }),
    "https://api.x.ai/v1/language-models",
    { authorization: `Bearer ${key}` },
  );
  return listing.map(({ models }) =>
    models.map((model) => ({
      id: model.id,
      released: model.created,
      context: model.context_length ?? undefined,
      // xAI quotes USD cents per 100M tokens.
      price:
        model.prompt_text_token_price != null && model.completion_text_token_price != null
          ? {
              input: model.prompt_text_token_price / 10_000,
              output: model.completion_text_token_price / 10_000,
            }
          : undefined,
    })),
  );
}

async function openrouter(): Listed {
  const listing = await getJson(
    z.object({
      data: z
        .array(
          z.object({
            id: z.string(),
            name: z.string(),
            created: unixDay,
            context_length: z.number().nullish(),
            top_provider: z.object({ max_completion_tokens: z.number().nullish() }).nullish(),
            pricing: z.object({ prompt: perMillion, completion: perMillion }),
            reasoning: z.object({ supported_efforts: z.array(z.string()).nullish() }).nullish(),
          }),
        )
        .min(1),
    }),
    "https://openrouter.ai/api/v1/models",
  );
  return listing.map(({ data }) =>
    data
      .filter((model) => !model.id.startsWith("~") && !model.id.includes(":"))
      .map((model) => ({
        id: model.id,
        name: model.name,
        released: model.created,
        context: model.context_length ?? undefined,
        output: model.top_provider?.max_completion_tokens ?? undefined,
        reasoning: model.reasoning?.supported_efforts ?? undefined,
        price: {
          input: model.pricing.prompt,
          output: model.pricing.completion,
        },
      })),
  );
}

async function vercel(): Listed {
  const listing = await getJson(
    z.object({
      data: z
        .array(
          z.object({
            id: z.string(),
            name: z.string(),
            type: z.string(),
            released: unixDay.nullish(),
            context_window: z.number().nullish(),
            max_tokens: z.number().nullish(),
            pricing: z
              .object({ input: perMillion.optional(), output: perMillion.optional() })
              .nullish(),
          }),
        )
        .min(1),
    }),
    "https://ai-gateway.vercel.sh/v1/models",
  );
  return listing.map(({ data }) =>
    data
      .filter((model) => model.type === "language")
      .map((model) => ({
        id: model.id,
        name: model.name,
        released: model.released ?? undefined,
        context: model.context_window ?? undefined,
        output: model.max_tokens ?? undefined,
        price:
          model.pricing?.input !== undefined && model.pricing.output !== undefined
            ? { input: model.pricing.input, output: model.pricing.output }
            : undefined,
      })),
  );
}

export async function collectProviderListings(): Promise<ProviderListing[]> {
  const collectors = Object.entries({
    codex,
    openai,
    anthropic,
    google,
    xai,
    openrouter,
    vercel,
  });
  return Promise.all(
    collectors.map(async ([provider, collect]) => {
      const listed = await collect();
      return listed.match<ProviderListing>({
        ok: (models) =>
          models.length > 0
            ? { provider, models }
            : { provider, skipped: "no usable models listed" },
        err: ({ message }) => ({ provider, skipped: message }),
      });
    }),
  );
}
