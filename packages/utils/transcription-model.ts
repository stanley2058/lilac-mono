import type { TranscriptionModel } from "ai";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import type { CoreConfig } from "./core-config";
import type { JSONObject } from "./core-config/types";
import { env } from "./env";
import { providers } from "./model-provider";
import { openAICompatibleServersOf, resolveModelRefResult } from "./model-slot";

function loadOpenAI(): typeof import("@ai-sdk/openai") {
  const mod: typeof import("@ai-sdk/openai") = require("@ai-sdk/openai");
  return mod;
}

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export type ResolvedTranscriptionModel = {
  spec: string;
  model: TranscriptionModel;
  providerOptions: { [provider: string]: JSONObject };
};

export class TranscriptionModelUnavailable extends TaggedError("TranscriptionModelUnavailable")<{
  readonly message: string;
}> {}

type TranscriptionProvider = {
  transcription(modelId: string): TranscriptionModel;
};

type OpenAIEndpoint = { baseURL: string; apiKey: string | undefined; modelId: string };

function unavailable(message: string) {
  return Result.err(new TranscriptionModelUnavailable({ message }));
}

/** Providers with their own speech-to-text API. A null client means the provider has no API key. */
const NATIVE_TRANSCRIPTION: Record<string, () => TranscriptionProvider | null | undefined> = {
  openai: () => providers.openai,
  groq: () => providers.groq,
  xai: () => providers.xai,
  google: () => providers.google,
  vercel: () => providers.vercel,
};

function openAICompatibleEndpoint(
  cfg: CoreConfig,
  modelId: string,
): ResultType<OpenAIEndpoint, TranscriptionModelUnavailable> {
  const servers = openAICompatibleServersOf(cfg);
  const slash = modelId.indexOf("/");
  const name = slash > 0 ? modelId.slice(0, slash) : "";
  const server = Object.hasOwn(servers, name) ? servers[name] : undefined;
  if (server) {
    const apiKey = server.apiKeyEnv ? process.env[server.apiKeyEnv]?.trim() : undefined;
    return Result.ok({
      baseURL: server.baseUrl,
      apiKey: apiKey || undefined,
      modelId: modelId.slice(slash + 1),
    });
  }
  const legacy = env.providers.openaiCompatible;
  if (!legacy.baseUrl)
    return unavailable(
      `No OpenAI-compatible server for '${modelId}': name a server from models.providers.openaiCompatible or set OPENAI_COMPATIBLE_BASE_URL`,
    );
  return Result.ok({ baseURL: legacy.baseUrl, apiKey: legacy.apiKey, modelId });
}

function openAIShapedEndpoint(
  cfg: CoreConfig,
  provider: string,
  modelId: string,
): ResultType<OpenAIEndpoint, TranscriptionModelUnavailable> {
  if (provider === "openai-compatible") return openAICompatibleEndpoint(cfg, modelId);
  const openrouter = env.providers.openrouter;
  if (!openrouter.apiKey) return unavailable("Set OPENROUTER_API_KEY to use OpenRouter models");
  return Result.ok({
    baseURL: openrouter.baseUrl || OPENROUTER_BASE_URL,
    apiKey: openrouter.apiKey,
    modelId,
  });
}

function hintOptions(voice: NonNullable<CoreConfig["voice"]>["transcription"]): JSONObject {
  return {
    ...(voice.language ? { language: voice.language } : {}),
    ...(voice.prompt ? { prompt: voice.prompt } : {}),
  };
}

function nativeHintOptions(
  provider: string,
  voice: NonNullable<CoreConfig["voice"]>["transcription"],
): JSONObject {
  if (provider !== "google") return hintOptions(voice);
  // Google takes BCP-47 language hints as a list and has no free-text prompt.
  return voice.language ? { languageCodes: [voice.language] } : {};
}

/**
 * Resolves `voice.transcription.model`. Returns null when voice input is off.
 *
 * OpenRouter and OpenAI-compatible servers implement OpenAI's multipart
 * `/audio/transcriptions` route, so they share the OpenAI client with a different base URL.
 */
export function resolveTranscriptionModelResult(
  cfg: CoreConfig,
): ResultType<ResolvedTranscriptionModel | null, TranscriptionModelUnavailable> {
  const voice = cfg.voice?.transcription;
  const model = voice?.model;
  if (!voice || !model) return Result.ok(null);
  const source = "voice.transcription.model";
  return Result.gen(function* () {
    const ref = yield* resolveModelRefResult(cfg, { model }, source).mapError(
      (error) => new TranscriptionModelUnavailable({ message: error.message }),
    );
    const native = Object.hasOwn(NATIVE_TRANSCRIPTION, ref.provider)
      ? NATIVE_TRANSCRIPTION[ref.provider]
      : undefined;
    if (native) {
      const provider = native();
      if (!provider) return unavailable(`Provider '${ref.provider}' is not configured`);
      return Result.ok({
        spec: ref.spec,
        model: provider.transcription(ref.modelId),
        providerOptions: { [ref.provider]: nativeHintOptions(ref.provider, voice) },
      });
    }
    if (ref.provider !== "openrouter" && ref.provider !== "openai-compatible")
      return unavailable(`Provider '${ref.provider}' has no speech-to-text API`);
    const endpoint = yield* openAIShapedEndpoint(cfg, ref.provider, ref.modelId);
    const client = loadOpenAI().createOpenAI({
      baseURL: endpoint.baseURL,
      // An empty key keeps the client from falling back to OPENAI_API_KEY for a keyless server.
      apiKey: endpoint.apiKey ?? "",
    });
    return Result.ok({
      spec: ref.spec,
      model: client.transcription(endpoint.modelId),
      // The OpenAI client picks verbose_json with segment timestamps for model ids it does not
      // know, and some hosted models reject that, so the request asks for plain JSON. The client
      // ignores this override for the model id `whisper-1` and always sends verbose_json.
      providerOptions: {
        openai: { ...hintOptions(voice), responseFormat: "json", timestampGranularities: [] },
      },
    });
  });
}
