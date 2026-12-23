import type { ServerWebSocket } from "bun";
import { withinRedisDeadline } from "../../../../../packages/event-bus/tests/helpers/isolated-redis";
import {
  ResponsesStore,
  encodeResponse,
  normalizeResponses,
  responsesError,
} from "./responses-protocol";

export type ModelToolCall = { id: string; name: string; args: unknown };
export type ModelMessage =
  | { role: "system"; text: string }
  | { role: "user"; text: string; files: string[] }
  | { role: "assistant"; text: string; toolCalls: ModelToolCall[] }
  | { role: "tool"; callId: string; output: string };

export type ModelProtocol = "chat-completions" | "responses-sse" | "responses-ws";

export type ModelRequest = {
  protocol: ModelProtocol;
  model: string;
  instructions: string;
  messages: ModelMessage[];
  tools: string[];
  toolSchemas: Record<string, unknown>;
  stream: boolean;
  raw: unknown;
};

/** Sends a chat-completions reply piece by piece as Core reads it, instead of as one body. */
export type ModelPacing = {
  /** Characters per delta. */
  delta: number;
  /** Spreads the whole reply over this time. Omit it to send as fast as Core reads. */
  durationMs?: number;
  /** Ends the reply where it is when this resolves. */
  until?: Promise<void>;
};

export type ModelReply = {
  text?: string;
  /** Sent before the text. Chat completions with `pace` only. */
  reasoning?: string;
  pace?: ModelPacing;
  toolCalls?: { name: string; args: unknown; id?: string }[];
  /** Says that the model used up its output tokens. Chat completions only. */
  cutOff?: boolean;
  fault?:
    | { kind: "error"; status: number; message: string; code?: string }
    /** WebSocket transports only. */
    | { kind: "close"; code: number; reason?: string };
};

export type ScenarioScript = (
  request: ModelRequest,
  model: ModelView,
) => ModelReply | Promise<ModelReply>;

/** Chat completions take no media in a tool result, so Core sends it in a user message after them. */
function holdsToolMedia(message: ModelMessage): boolean {
  return message.role === "user" && message.text.startsWith("Files that the tool calls above");
}

export class ModelView {
  private readonly messages: ModelMessage[];
  constructor(readonly request: ModelRequest) {
    this.messages = request.messages.filter((message) => !holdsToolMedia(message));
  }
  get step(): number {
    let step = 0;
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const message = this.messages[index]!;
      if (message.role === "user") return step;
      if (message.role === "assistant") step++;
    }
    return step;
  }
  get lastUserText(): string {
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const message = this.messages[index]!;
      if (message.role === "user") return message.text;
    }
    return "";
  }
  get userTexts(): string[] {
    return this.messages.flatMap((message) => (message.role === "user" ? [message.text] : []));
  }
  get lastToolResults(): { name: string; args: unknown; output: string }[] {
    const calls = new Map<string, ModelToolCall>();
    for (const message of this.messages)
      if (message.role === "assistant")
        for (const call of message.toolCalls) calls.set(call.id, call);
    const results: { name: string; args: unknown; output: string }[] = [];
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const message = this.messages[index]!;
      if (message.role !== "tool") break;
      const call = calls.get(message.callId);
      results.unshift({ name: call?.name ?? "unknown", args: call?.args, output: message.output });
    }
    return results;
  }
  result(name: string): string {
    const found = this.lastToolResults.find((result) => result.name === name);
    if (!found)
      throw new Error(
        `Model expected a ${name} result, got ${JSON.stringify(this.lastToolResults)}`,
      );
    return found.output;
  }
  json<T = Record<string, unknown>>(name: string): T {
    return JSON.parse(this.result(name)) as T;
  }
}

const SCENARIO_TAG = /\[scenario:([a-z0-9-]+)\]/u;
const TITLE_INSTRUCTION = "Name this conversation";
const SUMMARY_INSTRUCTION = "context summarization assistant";
/** About what providers count for one image. */
const IMAGE_TOKENS = 1_000;

/** One token per 4 ASCII characters and one per other character, which is close to real tokenizers. */
export function inputTokens(request: ModelRequest): number {
  let images = 0;
  const text = JSON.stringify(request.raw, (_key, value: unknown) => {
    if (typeof value !== "string" || !value.startsWith("data:")) return value;
    images += 1;
    return "";
  });
  const other = text.match(/[^\0-\x7f]/gu)?.length ?? 0;
  return Math.ceil((text.length - other) / 4) + other + images * IMAGE_TOKENS;
}

function textOf(content: unknown): { text: string; files: string[] } {
  if (typeof content === "string") return { text: content, files: [] };
  if (!Array.isArray(content)) return { text: "", files: [] };
  const texts: string[] = [];
  const files: string[] = [];
  for (const part of content as { type?: string; text?: string; image_url?: { url?: string } }[]) {
    if (typeof part.text === "string") texts.push(part.text);
    else if (part.type === "image_url" && part.image_url?.url) files.push(part.image_url.url);
    else if (part.type) files.push(part.type);
  }
  return { text: texts.join("\n"), files };
}

function normalizeChat(body: Record<string, unknown>): ModelRequest {
  const messages: ModelMessage[] = [];
  const instructions: string[] = [];
  for (const message of (body.messages ?? []) as Record<string, unknown>[]) {
    const { text, files } = textOf(message.content);
    switch (message.role) {
      case "system":
      case "developer":
        instructions.push(text);
        messages.push({ role: "system", text });
        break;
      case "user":
        messages.push({ role: "user", text, files });
        break;
      case "assistant":
        messages.push({
          role: "assistant",
          text,
          toolCalls: (
            (message.tool_calls ?? []) as {
              id: string;
              function: { name: string; arguments: string };
            }[]
          ).map((call) => ({
            id: call.id,
            name: call.function.name,
            args: JSON.parse(call.function.arguments || "{}"),
          })),
        });
        break;
      case "tool":
        messages.push({ role: "tool", callId: String(message.tool_call_id), output: text });
        break;
    }
  }
  return {
    protocol: "chat-completions",
    model: String(body.model),
    instructions: instructions.join("\n\n"),
    messages,
    tools: ((body.tools ?? []) as { function?: { name?: string } }[]).flatMap((tool) =>
      tool.function?.name ? [tool.function.name] : [],
    ),
    toolSchemas: Object.fromEntries(
      ((body.tools ?? []) as { function?: { name?: string; parameters?: unknown } }[]).flatMap(
        (tool) => (tool.function?.name ? [[tool.function.name, tool.function.parameters]] : []),
      ),
    ),
    stream: body.stream === true,
    raw: body,
  };
}

function finishReason(reply: ModelReply): string {
  if (reply.cutOff) return "length";
  return reply.toolCalls?.length ? "tool_calls" : "stop";
}

function chatChunks(reply: ModelReply, callIds: string[], promptTokens: number): unknown[] {
  const base = {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion.chunk",
    created: 1,
    model: "scripted",
  };
  const chunks: unknown[] = [];
  if (reply.text)
    for (const piece of reply.text.match(/[\s\S]{1,24}/gu) ?? [])
      chunks.push({
        ...base,
        choices: [{ index: 0, delta: { role: "assistant", content: piece }, finish_reason: null }],
      });
  for (const [index, call] of (reply.toolCalls ?? []).entries()) {
    chunks.push({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index,
                id: callIds[index],
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
  }
  chunks.push({
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason(reply) }],
    usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 },
  });
  return chunks;
}

function* deltas(text: string, size: number): Generator<string> {
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff && end < text.length) end += 1;
    yield text.slice(start, end);
    start = end;
  }
}

function pacedResponse(
  reply: ModelReply,
  pace: ModelPacing,
  callIds: string[],
  promptTokens: number,
): Response {
  const encoder = new TextEncoder();
  const base = {
    id: "chatcmpl-paced",
    object: "chat.completion.chunk",
    created: 1,
    model: "paced",
  };
  const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  const delta = (value: Record<string, string>) =>
    event({ ...base, choices: [{ index: 0, delta: value, finish_reason: null }] });
  const pieces = (function* () {
    for (const piece of deltas(reply.reasoning ?? "", pace.delta))
      yield delta({ role: "assistant", reasoning_content: piece });
    for (const piece of deltas(reply.text ?? "", pace.delta))
      yield delta({ role: "assistant", content: piece });
  })();
  const total = ((reply.reasoning?.length ?? 0) + (reply.text?.length ?? 0)) / pace.delta;
  const began = performance.now();
  let sent = 0;
  let isOver = false;
  void pace.until?.then(() => (isOver = true));
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        const due = pace.durationMs
          ? Math.ceil(((performance.now() - began) / pace.durationMs) * total)
          : sent + 16;
        let batch = "";
        for (let next = pieces.next(); ; next = pieces.next()) {
          if (next.done || isOver) {
            const tail = chatChunks({ ...reply, text: undefined }, callIds, promptTokens)
              .map(event)
              .join("");
            controller.enqueue(encoder.encode(`${batch}${tail}data: [DONE]\n\n`));
            controller.close();
            return;
          }
          batch += next.value;
          sent += 1;
          if (sent >= due) break;
        }
        controller.enqueue(encoder.encode(batch));
        // test-wait-justification: the pause is the model's own speed, which is what the case tests
        if (pace.durationMs) await Bun.sleep(10);
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function chatResponse(reply: ModelReply, stream: boolean, promptTokens: number): Response {
  const callIds = (reply.toolCalls ?? []).map(
    (call) => call.id ?? `call_${crypto.randomUUID().replaceAll("-", "")}`,
  );
  if (stream && reply.pace) return pacedResponse(reply, reply.pace, callIds, promptTokens);
  if (stream)
    return new Response(
      `${chatChunks(reply, callIds, promptTokens)
        .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
        .join("")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  return Response.json({
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: 1,
    model: "scripted",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: reply.text ?? "",
          ...(reply.toolCalls?.length
            ? {
                tool_calls: reply.toolCalls.map((call, index) => ({
                  id: callIds[index],
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.args) },
                })),
              }
            : {}),
        },
        finish_reason: finishReason(reply),
      },
    ],
    usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 },
  });
}

export type RecordedRequest = {
  scenario: string | undefined;
  request: ModelRequest;
  reply?: ModelReply;
};

class Gate {
  private readonly arrived = Promise.withResolvers<void>();
  private readonly released = Promise.withResolvers<void>();
  entered = false;
  get reached(): Promise<void> {
    return this.arrived.promise;
  }
  release(): void {
    this.released.resolve();
  }
  async pass(signal: AbortSignal): Promise<void> {
    this.entered = true;
    this.arrived.resolve();
    await Promise.race([
      this.released.promise,
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      ),
    ]);
  }
}

export class ScriptedModel {
  private readonly scripts = new Map<string, ScenarioScript>();
  private readonly gates = new Map<string, Gate[]>();
  readonly requests: RecordedRequest[] = [];
  readonly unhandled: string[] = [];
  private readonly listeners = new Set<() => void>();
  private server: ReturnType<typeof Bun.serve<{ abort: AbortController }>> | undefined;
  private readonly responses = new ResponsesStore();
  /** When true, WebSocket upgrades get 426, like a proxy that does not pass them through. */
  refuseUpgrades = false;
  /**
   * The context window. A request over it is refused as providers do, and chat completions report
   * their real input tokens instead of 10.
   */
  contextTokens: number | undefined;
  /** Answers requests that compact a history, because the text of those holds tags of old messages. */
  summarize: ScenarioScript | undefined;
  readonly headers: Record<string, string>[] = [];

  get url(): string {
    if (!this.server) throw new Error("Scripted model is not started");
    return this.server.url.href.replace(/\/$/u, "");
  }

  start(): this {
    this.server = Bun.serve<{ abort: AbortController }>({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (request, server) => {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/responses") && request.headers.get("upgrade") === "websocket") {
          this.headers.push(Object.fromEntries(request.headers));
          if (this.refuseUpgrades) return new Response("WebSockets are disabled", { status: 426 });
          if (server.upgrade(request, { data: { abort: new AbortController() } })) return undefined;
          return new Response("Upgrade failed", { status: 400 });
        }
        return this.handle(request);
      },
      websocket: {
        message: (socket, message) => void this.handleSocket(socket, String(message)),
        close: (socket) => socket.data.abort.abort(),
      },
    });
    return this;
  }

  async stop(): Promise<void> {
    for (const gates of this.gates.values()) for (const gate of gates) gate.release();
    await this.server?.stop(true);
  }

  /** Routes requests whose user messages carry `[scenario:<name>]` to the script. */
  script(name: string, script: ScenarioScript): string {
    this.scripts.set(name, script);
    return `[scenario:${name}]`;
  }

  hold(name: string): Gate {
    const gate = new Gate();
    const queue = this.gates.get(name) ?? [];
    queue.push(gate);
    this.gates.set(name, queue);
    return gate;
  }

  forScenario(name: string): RecordedRequest[] {
    return this.requests.filter((entry) => entry.scenario === name);
  }

  async waitFor(
    predicate: (entry: RecordedRequest) => boolean,
    label = "model request",
    timeoutMs = 30_000,
  ): Promise<RecordedRequest> {
    const found = new Promise<RecordedRequest>((resolve) => {
      const check = () => {
        const match = this.requests.find(predicate);
        if (!match) return;
        this.listeners.delete(check);
        resolve(match);
      };
      this.listeners.add(check);
      check();
    });
    return withinRedisDeadline(found, label, timeoutMs).catch((error: Error) => {
      throw new Error(`${error.message}\nModel saw:\n${this.describe()}`);
    });
  }

  describe(): string {
    return this.requests
      .map((entry, index) => {
        const messages = entry.request.messages
          .filter((message) => message.role !== "system")
          .map((message) => {
            if (message.role === "tool") return `  tool: ${message.output.slice(0, 160)}`;
            if (message.role === "assistant")
              return `  assistant: ${message.text.slice(0, 160)}${message.toolCalls.map((call) => ` [${call.name}]`).join("")}`;
            return `  user: ${message.text.replace(/<LILAC_META:v1>.*?<\/LILAC_META:v1>\s*/su, "").slice(0, 160)}`;
          })
          .join("\n");
        return `#${index} ${entry.scenario ?? "-"} -> ${JSON.stringify(entry.reply ?? null).slice(0, 200)}\n${messages}`;
      })
      .join("\n");
  }

  private record(entry: RecordedRequest): void {
    this.requests.push(entry);
    for (const listener of this.listeners) listener();
  }

  private async handle(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("Not found", { status: 404 });
    this.headers.push(Object.fromEntries(request.headers));
    const body = (await request.json()) as Record<string, unknown>;
    if (new URL(request.url).pathname.endsWith("/responses"))
      return this.handleResponses(body, request.signal);
    const normalized = normalizeChat(body);
    const reply = await this.reply(normalized, request.signal);
    if (reply.fault?.kind === "error")
      return Response.json(
        { error: { message: reply.fault.message, code: reply.fault.code } },
        { status: reply.fault.status },
      );
    const promptTokens = this.contextTokens === undefined ? 10 : inputTokens(normalized);
    return chatResponse(reply, normalized.stream, promptTokens);
  }

  private async handleResponses(
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Response> {
    const normalized = normalizeResponses(body, "responses-sse", this.responses);
    if ("error" in normalized)
      return Response.json(
        {
          error: {
            type: "invalid_request_error",
            code: normalized.code,
            message: normalized.error,
            param: null,
          },
        },
        { status: 400 },
      );
    const reply = await this.reply(normalized, signal);
    if (reply.fault?.kind === "error")
      return Response.json(
        {
          error: {
            type: "invalid_request_error",
            code: reply.fault.code ?? null,
            message: reply.fault.message,
            param: null,
          },
        },
        { status: reply.fault.status },
      );
    const { response, events } = encodeResponse(normalized, reply, this.responses);
    if (!normalized.stream) return Response.json(response);
    return new Response(
      events
        .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  }

  private async handleSocket(
    socket: ServerWebSocket<{ abort: AbortController }>,
    message: string,
  ): Promise<void> {
    const event = JSON.parse(message) as Record<string, unknown>;
    if (event.type !== "response.create") {
      socket.send(JSON.stringify(responsesError(`Unsupported client event ${String(event.type)}`)));
      return;
    }
    const { type: _type, ...body } = event;
    const normalized = normalizeResponses(body, "responses-ws", this.responses);
    if ("error" in normalized) {
      socket.send(JSON.stringify(responsesError(normalized.error, normalized.code)));
      return;
    }
    const reply = await this.reply(normalized, socket.data.abort.signal);
    if (socket.data.abort.signal.aborted) return;
    if (reply.fault?.kind === "close") {
      socket.close(reply.fault.code, reply.fault.reason);
      return;
    }
    if (reply.fault?.kind === "error") {
      socket.send(
        JSON.stringify(responsesError(reply.fault.message, reply.fault.code, reply.fault.status)),
      );
      return;
    }
    for (const encoded of encodeResponse(normalized, reply, this.responses).events)
      socket.send(JSON.stringify(encoded));
  }

  private scenarioOf(request: ModelRequest): string | undefined {
    // The newest tag wins, so a later message in a thread can hand off to another script.
    for (const message of request.messages.toReversed()) {
      if (message.role !== "user" && message.role !== "system") continue;
      const match = SCENARIO_TAG.exec(message.text);
      if (match) return match[1];
    }
    return SCENARIO_TAG.exec(request.instructions)?.[1];
  }

  private refusal(request: ModelRequest): ModelReply | undefined {
    if (this.contextTokens === undefined) return undefined;
    const tokens = inputTokens(request);
    if (tokens <= this.contextTokens) return undefined;
    return {
      fault: {
        kind: "error",
        status: 400,
        code: "context_length_exceeded",
        message: `This model's maximum context length is ${this.contextTokens} tokens. However, your messages resulted in ${tokens} tokens.`,
      },
    };
  }

  private async reply(request: ModelRequest, signal: AbortSignal): Promise<ModelReply> {
    const summary = this.summarize && request.instructions.includes(SUMMARY_INSTRUCTION);
    const scenario = summary ? "summary" : this.scenarioOf(request);
    const refusal = this.refusal(request);
    if (refusal) {
      this.record({ scenario, request, reply: refusal });
      return refusal;
    }
    if (
      request.instructions.includes(TITLE_INSTRUCTION) ||
      request.messages.some((m) => m.role === "user" && m.text.includes(TITLE_INSTRUCTION))
    ) {
      const reply = {
        text: JSON.stringify({ title: `Scenario ${scenario ?? "thread"}`, needsRefinement: false }),
      };
      this.record({ scenario: undefined, request, reply });
      return reply;
    }
    const script = summary ? this.summarize : scenario ? this.scripts.get(scenario) : undefined;
    if (!scenario || !script) {
      const summary = `${request.model}: ${JSON.stringify(request.messages.at(-1)).slice(0, 400)}`;
      this.unhandled.push(summary);
      this.record({ scenario, request });
      return {
        fault: { kind: "error", status: 400, message: `No scenario for request ${summary}` },
      };
    }
    const gate = this.gates.get(scenario)?.shift();
    if (gate) await gate.pass(signal);
    const entry: RecordedRequest = { scenario, request };
    this.record(entry);
    try {
      entry.reply = await script(request, new ModelView(request));
      for (const listener of this.listeners) listener();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.unhandled.push(`${scenario}: ${message}`);
      return { fault: { kind: "error", status: 400, message } };
    }
    return entry.reply;
  }
}
