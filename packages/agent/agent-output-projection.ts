import type { ToolSet } from "ai";
import type { AgentOutput } from "./agent-adapter";
import type { AgentAssistantMessageEvent } from "./agent-runtime-support";

export function projectAgentOutput(output: AgentOutput): AgentAssistantMessageEvent<ToolSet> {
  const { id } = output;
  const delta = output.delta ?? "";
  switch (output.kind) {
    case "text":
      switch (output.phase) {
        case "start":
          return { type: "text_start", id, providerMetadata: textMetadata(output) };
        case "delta":
          return { type: "text_delta", id, delta, providerMetadata: textMetadata(output) };
        case "end":
          return { type: "text_end", id };
      }
    case "reasoning":
      switch (output.phase) {
        case "start":
          return { type: "thinking_start", id };
        case "delta":
          return { type: "thinking_delta", id, delta };
        case "end":
          return { type: "thinking_end", id };
      }
    case "tool-input":
      switch (output.phase) {
        case "start":
          return { type: "toolcall_start", toolCallId: id, toolName: output.toolName ?? "" };
        case "delta":
          return { type: "toolcall_delta", toolCallId: id, delta };
        case "end":
          return { type: "toolcall_end", toolCallId: id };
      }
  }
}

function textMetadata(output: AgentOutput): AgentOutput["providerOptions"] {
  if (output.messagePhase === undefined) return output.providerOptions;
  return {
    ...output.providerOptions,
    openai: { ...output.providerOptions?.openai, phase: output.messagePhase },
  };
}
