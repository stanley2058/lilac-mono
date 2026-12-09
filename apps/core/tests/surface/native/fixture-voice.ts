import type { CoreConfig } from "@stanley2058/lilac-utils";

/** Dictated text and its cleaned form, so the browser fixture shows both voice steps. */
const TRANSCRIPTS = [
  {
    raw: "um so can you check the deploy logs from this morning, sorry, from last night and uh summarize the errors",
    cleaned: "Can you check the deploy logs from last night and summarize the errors?",
  },
  {
    raw: "add a section about the rollout plan you know with the three stages canary staging and then everyone",
    cleaned:
      "Add a section about the rollout plan with three stages:\n\n- Canary\n- Staging\n- Everyone",
  },
  {
    raw: "what changed in the composer since yesterday",
    cleaned: "What changed in the composer since yesterday?",
  },
];

function chatChunk(delta: Record<string, string>, finish: string | null) {
  return `data: ${JSON.stringify({
    id: "fixture-cleanup",
    object: "chat.completion.chunk",
    created: 0,
    model: "fixture-cleanup",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}),
  })}\n\n`;
}

function cleanedText(body: unknown): string {
  const messages =
    typeof body === "object" && body && "messages" in body && Array.isArray(body.messages)
      ? body.messages
      : [];
  const user = JSON.stringify(messages.findLast((message) => message?.role === "user") ?? "");
  const match = TRANSCRIPTS.find((entry) => user.includes(entry.raw));
  return match?.cleaned ?? "Fixture cleanup.";
}

/**
 * A local OpenAI-compatible server with speech-to-text and a cleanup model, so dictation works in
 * the browser fixture without a provider key. Any audio returns the next sample transcript.
 */
export function startFixtureVoice() {
  let next = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method === "POST" && pathname === "/v1/audio/transcriptions") {
        await request.arrayBuffer();
        const transcript = TRANSCRIPTS[next % TRANSCRIPTS.length]!;
        next += 1;
        return Response.json({ text: transcript.raw });
      }
      if (request.method === "POST" && pathname === "/v1/chat/completions") {
        const text = cleanedText(await request.json());
        const body = [
          chatChunk({ role: "assistant", content: text }, null),
          chatChunk({}, "stop"),
          "data: [DONE]\n\n",
        ].join("");
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  return {
    configure(config: CoreConfig) {
      config.models.providers = {
        openaiCompatible: {
          ...config.models.providers?.openaiCompatible,
          "fixture-voice": { baseUrl: `http://127.0.0.1:${server.port}/v1` },
        },
      };
      config.voice = {
        transcription: { model: "openai-compatible/fixture-voice/fixture-transcribe" },
        cleanup: { enabled: true, model: "openai-compatible/fixture-voice/fixture-cleanup" },
      };
    },
    stop: () => server.stop(true),
  };
}
