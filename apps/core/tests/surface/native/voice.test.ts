import { afterAll, beforeAll, expect, it } from "bun:test";
import {
  VOICE_AUDIO_MAX_BYTES,
  VOICE_TRANSCRIPTION_PATH,
  voiceTranscriptionReplySchema,
} from "@stanley2058/lilac-client-protocol";
import { parseCoreConfigV3ToUniversal } from "@stanley2058/lilac-utils/core-config";
import { createNativeVoice } from "../../../src/surface/native/voice";

type Captured = { path: string; authorization: string | null; form?: FormData; body?: unknown };
const captured: Captured[] = [];
let respond: (path: string) => Response = () => Response.json({ text: "" });
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  process.env.LILAC_VOICE_TEST_KEY = "voice-secret";
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const entry: Captured = { path, authorization: request.headers.get("authorization") };
      if (path.endsWith("/audio/transcriptions")) entry.form = await request.formData();
      else entry.body = await request.json();
      captured.push(entry);
      return respond(path);
    },
  });
});

afterAll(() => {
  void server.stop(true);
  delete process.env.LILAC_VOICE_TEST_KEY;
});

function config(voice?: object) {
  return parseCoreConfigV3ToUniversal({
    configVersion: 3,
    models: {
      providers: {
        openaiCompatible: {
          local: { baseUrl: `${server.url.origin}/v1`, apiKeyEnv: "LILAC_VOICE_TEST_KEY" },
        },
      },
    },
    ...(voice ? { voice } : {}),
  });
}

function voiceFor(voice?: object) {
  const warnings: string[] = [];
  const cfg = config(voice);
  return {
    warnings,
    service: createNativeVoice({ getConfig: () => cfg, warn: (message) => warnings.push(message) }),
  };
}

function audioRequest(bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) {
  return new Request(`http://lilac.test${VOICE_TRANSCRIPTION_PATH}`, {
    method: "POST",
    headers: { "content-type": "audio/wav", ...headers },
    body: bytes,
  });
}

// A 44-byte WAV header followed by silence, enough for media type detection.
function wav(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + 320);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) =>
    [...text].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  ascii(0, "RIFF");
  view.setUint32(4, bytes.byteLength - 8, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, 320, true);
  return bytes;
}

async function reply(response: Response | undefined) {
  expect(response?.status).toBe(200);
  return voiceTranscriptionReplySchema.parse(await response!.json());
}

it("reports voice input as off without a transcription model", async () => {
  const { service } = voiceFor();
  expect(service.status()).toEqual({ transcription: false, cleanup: false });
  expect(await reply(await service.handle(audioRequest(wav())))).toEqual({
    kind: "failed",
    reason: "not-configured",
    message: "Voice input is off. Set voice.transcription.model in Core settings.",
  });
});

it("ignores other paths and rejects other methods", async () => {
  const { service } = voiceFor({ transcription: { model: "openai-compatible/local/whisper" } });
  expect(await service.handle(new Request("http://lilac.test/api/other"))).toBeUndefined();
  const response = await service.handle(
    new Request(`http://lilac.test${VOICE_TRANSCRIPTION_PATH}`),
  );
  expect(response?.status).toBe(405);
});

it("sends OpenAI-compatible servers a JSON-format multipart request", async () => {
  captured.length = 0;
  respond = () => Response.json({ text: "  hello world \n" });
  const { service } = voiceFor({
    transcription: {
      model: "openai-compatible/local/whisper-large-v3",
      language: "en",
      prompt: "Lilac",
    },
  });
  expect(service.status()).toEqual({ transcription: true, cleanup: true });

  expect(await reply(await service.handle(audioRequest(wav())))).toEqual({
    kind: "text",
    text: "hello world",
  });
  expect(captured).toHaveLength(1);
  const request = captured[0]!;
  expect(request.path).toBe("/v1/audio/transcriptions");
  expect(request.authorization).toBe("Bearer voice-secret");
  expect(request.form?.get("model")).toBe("whisper-large-v3");
  expect(request.form?.get("response_format")).toBe("json");
  expect(request.form?.get("language")).toBe("en");
  expect(request.form?.get("prompt")).toBe("Lilac");
  expect(request.form?.has("timestamp_granularities[]")).toBe(false);
  const file = request.form?.get("file");
  expect(file instanceof File && file.name).toBe("audio.wav");
});

it("maps empty transcripts and provider rejections to typed failures", async () => {
  const { service, warnings } = voiceFor({
    transcription: { model: "openai-compatible/local/whisper" },
  });
  respond = () => Response.json({ text: "   " });
  expect(await reply(await service.handle(audioRequest(wav())))).toMatchObject({
    kind: "failed",
    reason: "no-speech",
  });

  respond = () => Response.json({ error: { message: "bad key" } }, { status: 401 });
  expect(await reply(await service.handle(audioRequest(wav())))).toMatchObject({
    kind: "failed",
    reason: "rejected",
  });
  expect(warnings).toEqual(["Voice transcription with openai-compatible/local/whisper failed"]);
});

it("rejects recordings over the size limit before calling the provider", async () => {
  captured.length = 0;
  const { service } = voiceFor({ transcription: { model: "openai-compatible/local/whisper" } });
  const response = await service.handle(
    audioRequest(wav(), { "content-length": String(VOICE_AUDIO_MAX_BYTES + 1) }),
  );
  expect(await reply(response)).toMatchObject({ kind: "failed", reason: "too-large" });
  expect(captured).toHaveLength(0);
});

it("reports providers without a speech-to-text API", async () => {
  const { service } = voiceFor({ transcription: { model: "anthropic/claude-sonnet-4-5" } });
  expect(await reply(await service.handle(audioRequest(wav())))).toMatchObject({
    kind: "failed",
    reason: "not-configured",
  });
});

function chatStream(text: string): Response {
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chat",
      object: "chat.completion.chunk",
      created: 0,
      model: "cleanup",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  return new Response(
    `${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

it("cleans up transcripts with the configured model and treats the transcript as data", async () => {
  captured.length = 0;
  respond = () => chatStream("Meet at 5.");
  const { service } = voiceFor({
    transcription: { model: "openai-compatible/local/whisper" },
    cleanup: { model: "openai-compatible/local/cleanup", instructions: "Use British spelling." },
  });

  const cleaned = await service.cleanup("um meet at 4 sorry 5");
  expect(cleaned.isOk() ? cleaned.value : cleaned.error).toBe("Meet at 5.");
  const body = captured[0]?.body as { messages: { role: string; content: unknown }[] };
  expect(JSON.stringify(body.messages)).toContain(
    "<transcript>\\num meet at 4 sorry 5\\n</transcript>",
  );
  expect(JSON.stringify(body.messages)).toContain("Use British spelling.");
});

it("refuses cleanup when it is turned off", async () => {
  const { service } = voiceFor({
    transcription: { model: "openai-compatible/local/whisper" },
    cleanup: { enabled: false },
  });
  expect(service.status()).toEqual({ transcription: true, cleanup: false });
  expect((await service.cleanup("hello")).isErr()).toBe(true);
});
