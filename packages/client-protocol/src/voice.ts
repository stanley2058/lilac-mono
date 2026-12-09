import { z } from "zod";

/** Raw-body route: the browser posts a WAV recording and receives `voiceTranscriptionReplySchema`. */
export const VOICE_TRANSCRIPTION_PATH = "/api/voice/transcriptions";
/** The common hosted limit, which OpenAI, Groq and OpenRouter apply to multipart uploads. */
export const VOICE_AUDIO_MAX_BYTES = 25 * 1024 * 1024;
export const VOICE_TEXT_MAX_LENGTH = 50_000;

export const voiceStatusSchema = z.strictObject({
  transcription: z.boolean(),
  cleanup: z.boolean(),
});

export const voiceFailureReasonSchema = z.enum([
  "not-configured",
  "too-large",
  "no-speech",
  "rate-limited",
  "timeout",
  "rejected",
  "unavailable",
]);

export const voiceTranscriptionReplySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), text: z.string().max(VOICE_TEXT_MAX_LENGTH) }),
  z.strictObject({
    kind: z.literal("failed"),
    reason: voiceFailureReasonSchema,
    message: z.string().min(1).max(512),
  }),
]);

export const voiceCleanupInputSchema = z.strictObject({
  text: z.string().min(1).max(VOICE_TEXT_MAX_LENGTH),
});
export const voiceCleanupReplySchema = z.strictObject({
  text: z.string().max(VOICE_TEXT_MAX_LENGTH),
});

export type VoiceStatus = z.infer<typeof voiceStatusSchema>;
export type VoiceFailureReason = z.infer<typeof voiceFailureReasonSchema>;
export type VoiceTranscriptionReply = z.infer<typeof voiceTranscriptionReplySchema>;
