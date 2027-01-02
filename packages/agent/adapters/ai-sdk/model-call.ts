import {
  gateway,
  streamText,
  wrapLanguageModel,
  type UserModelMessage,
  NoSuchToolError,
  type AssistantContent,
  type AssistantModelMessage,
  type Experimental_DownloadFunction as DownloadFunction,
  type FinishReason,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolModelMessage,
  type ToolResultPart,
  type ToolSet,
} from "ai";
import type { ModelReasoningEffort } from "@stanley2058/lilac-utils/core-config/types";
import {
  normalizeReplayMessages,
  normalizeToolCallInputValue,
} from "@stanley2058/lilac-utils/tool-call-input-normalization";
import {
  type AiSdkPiAgentOptions,
  canonicalToolName,
  projectAiSdkTextStreamPart,
  extractToolCallsFromMessages,
} from "./support";
import {
  cloneMessage,
  upsertTextPart,
  recoveryToolOutput,
  type AgentAssistantMessageEvent,
  type AgentEvent,
  type TurnAbortReason,
  type TurnErrorPhase,
} from "../../agent-runtime-support";
import {
  type OpaqueAgentValue,
  captureAgentPromise,
  rethrowAgentPanic,
} from "../../failure-adapters";

export interface AiSdkModelCallInput {
  model: LanguageModel;
  system: Parameters<typeof streamText>[0]["instructions"];
  messages: ModelMessage[];
  tools?: ToolSet;
  reasoning?: ModelReasoningEffort;
  providerOptions?: Parameters<typeof streamText>[0]["providerOptions"];
  download?: DownloadFunction;
  maxRetries?: number;
  beforeProviderDispatch?: AiSdkPiAgentOptions["beforeProviderDispatch"];
  abortSignal?: AbortSignal;
  host: {
    emit(event: AgentEvent<ToolSet>): void;
    checkpointDraft(message: AssistantModelMessage): void;
    setStreamMessage(message: AssistantModelMessage | null): void;
    normalizeNewToolMessage(message: ToolModelMessage): Promise<ToolModelMessage>;
    normalizeNewAssistantMessage(message: AssistantModelMessage): Promise<AssistantModelMessage>;
    clearNormalizedToolCallIds(): void;
    markProviderTool(): void;
    onErrorPhase(phase: TurnErrorPhase): void;
    getAbortReason(): TurnAbortReason;
    abortModel(reason: TurnAbortReason): never;
    failModel(cause: OpaqueAgentValue, message: string): never;
  };
}

export interface AiSdkModelCallResult {
  finishReason: FinishReason;
  newMessages: ModelMessage[];
  toolCalls: ReturnType<typeof extractToolCallsFromMessages>;
  usage: LanguageModelUsage;
  totalUsage: LanguageModelUsage;
  modelInputMessages: ModelMessage[];
}

type ProviderOptions = NonNullable<ModelMessage["providerOptions"]>;
type ProviderValue = ProviderOptions[string][string];

function normalizeProviderValue(
  value: Exclude<ProviderValue, undefined>,
): Exclude<ProviderValue, undefined> {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(normalizeProviderValue);
  return normalizeProviderRecord(value);
}

function normalizeProviderRecord(
  options: ProviderOptions[string] | readonly Exclude<ProviderValue, undefined>[],
): ProviderOptions[string] {
  // Anthropic caller metadata can include toolId: undefined, which is not stored JSON.
  return Object.fromEntries(
    Object.entries(options).flatMap(([key, entry]) => {
      if (entry === undefined) return [];
      return [[key, normalizeProviderValue(entry)]];
    }),
  );
}

function normalizeProviderOptions<T extends { providerOptions?: ProviderOptions }>(value: T): T {
  if (!value.providerOptions) return value;
  return {
    ...value,
    providerOptions: Object.fromEntries(
      Object.entries(value.providerOptions).map(([provider, options]) => [
        provider,
        normalizeProviderRecord(options),
      ]),
    ),
  };
}

function normalizeToolOutputProviderOptions(
  output: ToolResultPart["output"],
): ToolResultPart["output"] {
  if (output.type !== "content") {
    return "providerOptions" in output ? normalizeProviderOptions(output) : output;
  }
  return {
    ...output,
    value: output.value.map((part) =>
      "providerOptions" in part ? normalizeProviderOptions(part) : part,
    ),
  };
}

function normalizeMessageProviderOptions<T extends ModelMessage>(message: T): T {
  const normalized = normalizeProviderOptions(message);
  if (typeof normalized.content === "string") return normalized;
  return {
    ...normalized,
    content: normalized.content.map((part) => {
      const normalizedPart = "providerOptions" in part ? normalizeProviderOptions(part) : part;
      if (normalizedPart.type !== "tool-result") return normalizedPart;
      return {
        ...normalizedPart,
        output: normalizeToolOutputProviderOptions(normalizedPart.output),
      };
    }),
  };
}

// The SDK can await downloads and retry a prepared prompt without another agent step.
// Check each handoff synchronously, with no await between the event and provider dispatch.
function withDispatchNotices(
  input: AiSdkModelCallInput,
  notices: UserModelMessage[],
): LanguageModel {
  const model =
    typeof input.model === "string"
      ? (globalThis.AI_SDK_DEFAULT_PROVIDER ?? gateway).languageModel(input.model)
      : input.model;
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      wrapStream: ({ model, params }) => {
        notices.push(...(input.beforeProviderDispatch?.([...input.messages, ...notices]) ?? []));
        const additions = notices.map(({ content, providerOptions }) => ({
          role: "user" as const,
          content:
            typeof content === "string"
              ? [{ type: "text" as const, text: content }]
              : content.filter((part) => part.type === "text"),
          providerOptions,
        }));
        input.host.emit({ type: "model_request_sent" });
        return model.doStream(
          additions.length ? { ...params, prompt: [...params.prompt, ...additions] } : params,
        );
      },
    },
  });
}

export async function executeAiSdkModelCall(
  input: AiSdkModelCallInput,
): Promise<AiSdkModelCallResult> {
  const notices: UserModelMessage[] = [];
  const result = streamText({
    model: withDispatchNotices(input, notices),
    instructions: input.system,
    messages: input.messages,
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    experimental_repairToolCall: async ({ toolCall, tools, error }) => {
      if (NoSuchToolError.isInstance(error)) {
        const toolName = canonicalToolName(toolCall.toolName);
        return toolName !== toolCall.toolName && tools[toolName] ? { ...toolCall, toolName } : null;
      }
      return null;
    },
    reasoning: input.reasoning,
    providerOptions: input.providerOptions,
    experimental_download: input.download,
    ...(input.maxRetries === undefined ? {} : { maxRetries: input.maxRetries }),
    abortSignal: input.abortSignal,
    onError: () => {},
  });

  let assistantStarted = false;
  let partialAssistant: Omit<AssistantModelMessage, "content"> & {
    content: Exclude<AssistantContent, string>;
  } = {
    role: "assistant",
    content: [],
  };
  // Tool calls observed in `stream` may still have raw/unvalidated JSON.
  // They are useful for UI events, but we must execute tools only from the
  // finalized `response.messages` (post-parse + schema validation).

  const checkpointDraft = () =>
    input.host.checkpointDraft(normalizeMessageProviderOptions(partialAssistant));

  const emitUpdate = (assistantMessageEvent: AgentAssistantMessageEvent) =>
    input.host.emit({
      type: "message_update",
      message: cloneMessage(partialAssistant),
      assistantMessageEvent,
    });

  let aborted = false;

  for await (const externalPart of result.stream) {
    const projectedPart = projectAiSdkTextStreamPart(externalPart);
    if (projectedPart.kind === "unsupported") continue;
    if (projectedPart.kind === "abort") {
      aborted = true;
      break;
    }
    if (input.abortSignal?.aborted) {
      aborted = true;
      break;
    }
    if (projectedPart.kind === "start-step") {
      continue;
    }

    if (
      !assistantStarted &&
      (projectedPart.kind === "text-start" ||
        projectedPart.kind === "text-delta" ||
        projectedPart.kind === "reasoning-start" ||
        projectedPart.kind === "reasoning-delta" ||
        projectedPart.kind === "tool-input-start" ||
        projectedPart.kind === "tool-input-delta" ||
        projectedPart.kind === "tool-call" ||
        projectedPart.kind === "custom" ||
        projectedPart.kind === "source" ||
        projectedPart.kind === "file" ||
        projectedPart.kind === "reasoning-file")
    ) {
      assistantStarted = true;
      input.host.setStreamMessage(partialAssistant);
      input.host.emit({
        type: "message_start",
        message: cloneMessage(partialAssistant),
      });
    }

    switch (projectedPart.kind) {
      case "text-start": {
        const part = projectedPart.raw;
        // Some providers omit the preceding block's explicit end event. A new
        // block still makes the accumulated prefix a completed boundary.
        checkpointDraft();
        emitUpdate({ type: "text_start", id: part.id, providerMetadata: part.providerMetadata });
        break;
      }
      case "text-delta": {
        const part = projectedPart.raw;
        if (partialAssistant.content.at(-1)?.type === "reasoning") {
          checkpointDraft();
        }
        upsertTextPart(partialAssistant.content, "text", part.text);
        input.host.setStreamMessage(partialAssistant);
        emitUpdate({
          type: "text_delta",
          id: part.id,
          delta: part.text,
          providerMetadata: part.providerMetadata,
        });
        break;
      }
      case "text-end": {
        const part = projectedPart.raw;
        if (input.abortSignal?.aborted) break;
        checkpointDraft();
        emitUpdate({ type: "text_end", id: part.id });
        break;
      }
      case "reasoning-start": {
        const part = projectedPart.raw;
        checkpointDraft();
        emitUpdate({ type: "thinking_start", id: part.id });
        break;
      }
      case "reasoning-delta": {
        const part = projectedPart.raw;
        if (partialAssistant.content.at(-1)?.type === "text") {
          checkpointDraft();
        }
        upsertTextPart(partialAssistant.content, "reasoning", part.text);
        input.host.setStreamMessage(partialAssistant);
        emitUpdate({ type: "thinking_delta", id: part.id, delta: part.text });
        break;
      }
      case "reasoning-end": {
        const part = projectedPart.raw;
        if (input.abortSignal?.aborted) break;
        checkpointDraft();
        emitUpdate({ type: "thinking_end", id: part.id });
        break;
      }
      case "tool-input-start": {
        const part = projectedPart.raw;
        checkpointDraft();
        if (part.providerExecuted === true) {
          input.host.markProviderTool();
        }
        emitUpdate({ type: "toolcall_start", toolCallId: part.id, toolName: part.toolName });
        break;
      }
      case "tool-input-delta": {
        const part = projectedPart.raw;
        emitUpdate({ type: "toolcall_delta", toolCallId: part.id, delta: part.delta });
        break;
      }
      case "tool-input-end": {
        const part = projectedPart.raw;
        emitUpdate({ type: "toolcall_end", toolCallId: part.id });
        break;
      }
      case "custom":
      case "source":
      case "file":
        emitUpdate({ type: projectedPart.kind });
        break;
      case "reasoning-file":
        emitUpdate({ type: "reasoning_file" });
        break;
      case "tool-call": {
        const part = projectedPart.raw;
        if (input.abortSignal?.aborted) break;
        checkpointDraft();
        const { toolCallId, toolName, input: toolInput } = part;
        if (part.providerExecuted === true) {
          input.host.markProviderTool();
        }
        partialAssistant.content.push({
          type: "tool-call",
          toolCallId,
          toolName,
          input: normalizeToolCallInputValue(toolInput),
          providerExecuted: part.providerExecuted,
        });
        input.host.setStreamMessage(partialAssistant);
        break;
      }
      case "tool-result": {
        const part = projectedPart.raw;
        if (input.abortSignal?.aborted) break;
        if (part.providerExecuted === true) {
          input.host.markProviderTool();
          partialAssistant.content.push({
            type: "tool-result",
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            output: recoveryToolOutput(part.output),
          });
          input.host.setStreamMessage(partialAssistant);
          checkpointDraft();
        }
        break;
      }
      case "tool-error": {
        const part = projectedPart.raw;
        if (input.abortSignal?.aborted) break;
        if (part.providerExecuted === true) {
          input.host.markProviderTool();
          partialAssistant.content.push({
            type: "tool-result",
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            output: { type: "error-text", value: String(part.error) },
          });
          input.host.setStreamMessage(partialAssistant);
          checkpointDraft();
        }
        break;
      }
      case "tool-output-denied": {
        const part = projectedPart.raw;
        if (input.abortSignal?.aborted) break;
        if (part.providerExecuted === true) {
          input.host.markProviderTool();
          partialAssistant.content.push({
            type: "tool-result",
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            output: { type: "execution-denied", reason: "Tool output was denied." },
          });
          input.host.setStreamMessage(partialAssistant);
          checkpointDraft();
        }
        break;
      }
      case "tool-approval-response": {
        const part = projectedPart.raw;
        if (part.providerExecuted === true) {
          input.host.markProviderTool();
        }
        break;
      }
      case "tool-approval-request": {
        const part = projectedPart.raw;
        if (part.toolCall.providerExecuted === true) {
          input.host.markProviderTool();
        }
        break;
      }
      case "error": {
        const part = projectedPart.raw;
        input.host.failModel(part.error, "AI SDK model stream failed");
      }
    }
  }

  if (aborted) {
    if (assistantStarted) {
      input.host.emit({
        type: "message_end",
        message: cloneMessage(partialAssistant),
      });
    }
    input.host.setStreamMessage(null);

    const reason: TurnAbortReason = input.host.getAbortReason();

    input.host.abortModel(reason);
  }

  const responseAttempt = await captureAgentPromise(async () => ({
    response: (await result.finalStep).response,
    finishReason: await result.finishReason,
    usage: await result.usage,
    totalUsage: await result.usage,
    warnings: await result.warnings,
  }));
  if (responseAttempt.isErr()) {
    const e = responseAttempt.error;
    rethrowAgentPanic(e);
    if (input.abortSignal?.aborted) {
      if (assistantStarted) {
        input.host.emit({
          type: "message_end",
          message: cloneMessage(partialAssistant),
        });
      }
      input.host.setStreamMessage(null);

      const reason: TurnAbortReason = input.host.getAbortReason();

      input.host.abortModel(reason);
    }
    input.host.failModel(e, "AI SDK model response failed");
  }
  const { response, finishReason, usage, totalUsage, warnings } = responseAttempt.value;
  input.host.onErrorPhase("post-model");
  input.host.emit({ type: "model_usage", responses: [usage] });

  if (warnings && warnings.length > 0) {
    input.host.emit({
      type: "turn_warnings",
      warnings,
    });
  }

  const newMessages: ModelMessage[] = [];
  for (const responseMessage of normalizeReplayMessages(response.messages)) {
    const message = normalizeMessageProviderOptions(responseMessage);
    if (message.role === "tool") {
      newMessages.push(await input.host.normalizeNewToolMessage(message));
    } else if (message.role === "assistant") {
      newMessages.push(await input.host.normalizeNewAssistantMessage(message));
    } else {
      newMessages.push(message);
    }
  }
  input.host.clearNormalizedToolCallIds();
  const toolCalls = extractToolCallsFromMessages(newMessages);

  const assistantMessage = newMessages.find((m) => m.role === "assistant");
  if (assistantStarted) {
    if (assistantMessage) {
      input.host.emit({
        type: "message_end",
        message: cloneMessage(assistantMessage),
      });
    } else {
      input.host.emit({
        type: "message_end",
        message: cloneMessage(partialAssistant),
      });
    }
  }
  input.host.setStreamMessage(null);

  for (const m of newMessages) {
    if (m.role === "tool") {
      input.host.emit({ type: "message_start", message: cloneMessage(m) });
      input.host.emit({ type: "message_end", message: cloneMessage(m) });
    }
  }

  return {
    finishReason,
    newMessages,
    toolCalls,
    usage,
    totalUsage,
    modelInputMessages: [...input.messages, ...notices].map(cloneMessage),
  };
}
