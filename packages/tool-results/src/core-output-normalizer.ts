import type { NormalizeToolResultOutputFn } from "@stanley2058/lilac-agent";
import {
  createOverflowReferenceNormalizer,
  type NormalizeSettledToolResultOutputsFn,
  type ToolResultOutput,
  type ToolResultOutputGroupNormalizer,
  type ToolResultOutputNormalizerOwner,
} from "./tool-result-output-normalizer";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import { isRecord } from "@stanley2058/lilac-utils/runtime-utils";

import type { ToolResultArtifactStore } from "./core-artifact-store";
import { redactSecrets } from "./secret-redaction";

export function createToolResultOutputNormalizer(params: {
  artifacts?: ToolResultArtifactStore;
  owner: ToolResultOutputNormalizerOwner;
  getOutputConfig: () => CoreConfig["tools"]["output"];
}): ToolResultOutputGroupNormalizer {
  const normalizeOverflow = createOverflowReferenceNormalizer({
    ...params,
    sanitize: redactSecrets,
  });

  const normalize: NormalizeToolResultOutputFn = async (output, context) => {
    if (
      context.bypassGenericOutputNormalizer === true &&
      context.toolName === "subagent_delegate" &&
      (output.type === "json" || output.type === "error-json") &&
      isRecord(output.value) &&
      typeof output.value.finalText === "string"
    ) {
      const normalized = await normalizeOverflow(
        { type: "text", value: output.value.finalText },
        { toolCallId: context.toolCallId, toolName: "subagent_result" },
      );
      return {
        ...output,
        value: {
          ...output.value,
          finalText:
            normalized.type === "text" || normalized.type === "error-text"
              ? normalized.value
              : output.value.finalText,
        },
      };
    }
    if (context.bypassGenericOutputNormalizer === true) return output;
    return normalizeOverflow(output, context);
  };

  const normalizeSettled: NormalizeSettledToolResultOutputsFn = (entries) =>
    normalizeOverflow.normalizeSettled(entries, normalize);

  return Object.assign(normalize, { normalizeSettled });
}

export async function normalizeSubagentFinalText(params: {
  normalize: NormalizeToolResultOutputFn;
  finalText: string;
  toolCallId: string;
}): Promise<string> {
  const normalized = await params.normalize(
    { type: "text", value: params.finalText },
    { toolCallId: params.toolCallId, toolName: "subagent_result" },
  );
  return normalized.type === "text" || normalized.type === "error-text"
    ? normalized.value
    : params.finalText;
}

export type { ToolResultOutput };
