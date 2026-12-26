import { z } from "zod";

export const openAICompactionPartSchema = z
  .object({
    type: z.literal("custom"),
    kind: z.literal("openai.compaction"),
    providerOptions: z.unknown().optional(),
  })
  .loose();

export type OpenAICompactionPart = z.infer<typeof openAICompactionPartSchema>;

export const openAIMessagePhaseSchema = z.enum(["commentary", "final_answer"]);
export type OpenAIMessagePhase = z.infer<typeof openAIMessagePhaseSchema>;

const openAIMessagePhaseMetadataSchema = z.object({
  openai: z.object({ phase: openAIMessagePhaseSchema }),
});

export function openAIMessagePhase(value: unknown): OpenAIMessagePhase | undefined {
  if (value === undefined) return undefined;
  const parsed = openAIMessagePhaseMetadataSchema.safeParse(value);
  return parsed.success ? parsed.data.openai.phase : undefined;
}

export function decodeOpenAICompactionPart(value: unknown): OpenAICompactionPart | undefined {
  if (!value || typeof value !== "object") return undefined;
  const type = Object.getOwnPropertyDescriptor(value, "type");
  if (type && "value" in type && type.value !== "custom") return undefined;
  const parsed = openAICompactionPartSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function isOpenAICompactionPart(value: unknown): value is OpenAICompactionPart {
  return decodeOpenAICompactionPart(value) !== undefined;
}
