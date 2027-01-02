import type { ModelMessage, ToolSet } from "ai";
import { Result } from "better-result";
import {
  codexAudioMediaType,
  createCodexOAuthProvider,
} from "@stanley2058/lilac-utils/model-provider";
import { codexSessionHeaders } from "@stanley2058/lilac-utils/codex-provider-auth";
import type { ResponsesTransportMode } from "@stanley2058/lilac-utils/env";
import type { AgentAdapter, AgentExecution } from "../../agent-adapter";
import type { AgentExecutionHost } from "../../agent-execution-host";
import { AiSdkAgentAdapter } from "../ai-sdk/adapter";
import { executeAiSdkModelCall } from "../ai-sdk/model-call";
import type { AiSdkPiAgentOptions } from "../ai-sdk/support";
import { OpenAIResponsesAgentAdapter } from "../openai-responses/adapter";
import { openAIRequestCodec } from "../openai-responses/input";
import type { OpenAIRequestCodec } from "../openai-responses/protocol";
import { createResponsesTransport } from "../openai-responses/transport";
import {
  createResponsesDiagnostics,
  type ResponsesDiagnostics,
} from "../openai-responses/diagnostics";
import { createCodexConnectionOptions } from "./connection";
import {
  createCodexWebSocketEventNormalizer,
  normalizeCodexWebSocketRequest,
  readCodexTurnState,
} from "./compatibility";

const codexTransport = createResponsesTransport({
  normalizeRequest: normalizeCodexWebSocketRequest,
  createEventNormalizer: createCodexWebSocketEventNormalizer,
  readTurnState: readCodexTurnState,
});
const resolveCodexConnection = createCodexConnectionOptions({ responsesTransport: "auto" });
const codexSseProvider = createCodexOAuthProvider({ responsesTransport: "sse" });

export function withCodexAudioInput(
  messages: readonly ModelMessage[],
  options: ModelMessage["providerOptions"],
): ModelMessage["providerOptions"] {
  // The SDK's file switch applies to the entire request. Keep unrelated files subject to validation.
  let hasAudio = false;
  for (const message of messages) {
    if (message.role !== "user" || typeof message.content === "string") continue;
    for (const part of message.content) {
      if (
        part.type !== "file" ||
        part.mediaType === "image" ||
        part.mediaType.startsWith("image/") ||
        part.mediaType === "application/pdf"
      )
        continue;
      if (!codexAudioMediaType(part.mediaType)) return options;
      hasAudio = true;
    }
  }
  if (!hasAudio) return options;
  return { ...options, openai: { ...options?.openai, passThroughUnsupportedFiles: true } };
}

export const codexRequestCodec: OpenAIRequestCodec = {
  ...openAIRequestCodec,
  request(input) {
    const providerOptions = withCodexAudioInput(input.context.messages, input.providerOptions);
    return openAIRequestCodec.request({
      ...input,
      context: {
        ...input.context,
        tools: input.context.tools.map((tool) => ({ ...tool, strict: tool.strict ?? false })),
      },
      providerOptions: {
        ...providerOptions,
        openai: {
          ...providerOptions?.openai,
          store: false,
          conversation: undefined,
          previousResponseId: undefined,
        },
      },
    });
  },
  messages(messages, options) {
    return openAIRequestCodec.messages(messages, { ...options, store: false });
  },
};

export type CodexAgentAdapterSettings = {
  model: string;
  transport: ResponsesTransportMode;
  resolveConnection?: ReturnType<typeof createCodexConnectionOptions>;
  transportClient?: ReturnType<typeof createResponsesTransport>;
  diagnostics?: ResponsesDiagnostics;
};

export class CodexAgentAdapter implements AgentAdapter<AgentExecutionHost> {
  private readonly delegate: AgentAdapter<AgentExecutionHost>;
  private readonly diagnostics: ResponsesDiagnostics;
  private readonly usesSse: boolean;

  constructor(options: AiSdkPiAgentOptions<ToolSet>, settings: CodexAgentAdapterSettings) {
    this.diagnostics =
      settings.diagnostics ??
      createResponsesDiagnostics({
        provider: "codex",
        model: settings.model,
      });
    this.usesSse = settings.transport === "sse";
    const fallback = new AiSdkAgentAdapter(
      { ...options, model: codexSseProvider.responses(settings.model) },
      (call) =>
        executeAiSdkModelCall({
          ...call,
          providerOptions: withCodexAudioInput(call.messages, call.providerOptions),
        }),
    );
    if (settings.transport === "sse") {
      this.delegate = fallback;
      return;
    }
    const resolve = settings.resolveConnection ?? resolveCodexConnection;
    const transport = settings.transportClient ?? codexTransport;
    const promptCacheKey = options.providerOptions?.openai?.promptCacheKey;
    const sessionHeaders =
      typeof promptCacheKey === "string" ? codexSessionHeaders(promptCacheKey) : {};
    this.delegate = new OpenAIResponsesAgentAdapter({
      model: settings.model,
      transport: settings.transport,
      nativeSteering: false,
      nativeToolSearch: true,
      diagnostics: this.diagnostics,
      requestCodec: codexRequestCodec,
      fallback,
      connect: async (signal, diagnostics) => {
        const connection = await resolve(signal);
        if (connection.isErr()) return Result.err(connection.error);
        return transport.connect(
          {
            ...connection.value,
            headers: { ...connection.value.headers, ...sessionHeaders },
            mode: settings.transport,
          },
          signal,
          diagnostics,
        );
      },
    });
  }

  createExecution(
    context: Parameters<AgentAdapter<AgentExecutionHost>["createExecution"]>[0],
  ): AgentExecution {
    if (this.usesSse) {
      this.diagnostics
        .withContext({ attemptId: context.attemptId })
        .log("responses adapter selected", {
          adapter: "ai-sdk",
          transport: "sse",
          steering: "boundary",
        });
    }
    return this.delegate.createExecution(context);
  }
}
