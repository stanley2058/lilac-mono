import { nativeThreadId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import { tool } from "ai";
import { Result } from "better-result";
import { z } from "zod";

import {
  questionAnswersSchema,
  questionToolInputSchema,
  QuestionUnavailable,
} from "@stanley2058/lilac-surface-contracts/question-domain";
import type { QuestionService } from "@stanley2058/lilac-request-delivery/question-service";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";

const questionRequestContextSchema = z.object({
  requestId: z.string().min(1),
  requestDeliveryId: z.string().min(1),
  sessionId: z.string().min(1),
  requestClient: z.enum(["discord", "native"]),
  currentTurnUserId: z.string().min(1).optional(),
  currentTurnMessageRef: z
    .strictObject({
      platform: z.enum(["discord", "native"]),
      channelId: z.string().min(1),
      messageId: z.string().min(1),
    })
    .optional(),
  requestInitiator: z.strictObject({
    platform: z.enum(["discord", "native"]),
    userId: z.string().min(1),
  }),
  requestInitiatorSessionId: z.string().min(1),
  metadata: z
    .object({
      onActivity: z
        .function({
          input: [z.enum(["tool", "subagent"])],
          output: z.void(),
        })
        .optional(),
    })
    .loose()
    .optional(),
});

export function formatQuestionToolArgs(input: unknown): string {
  const decoded = questionToolInputSchema.safeParse(input);
  if (!decoded.success) return "question";
  const first = decoded.data.questions[0];
  return first ? first.header : "question";
}

export function createQuestionTool(service: QuestionService, platform?: "native" | "discord") {
  let deferredStep =
    "finish independent work, then yield (on native, end your turn for a normal reply; on Discord, call skip_reply for question_result)";
  if (platform === "native") {
    deferredStep =
      "finish independent work and yield so the user replies normally (including attachments)";
  } else if (platform === "discord") {
    deferredStep =
      "finish independent work, then call skip_reply with your wait reason for question_result";
  }
  return tool({
    description: `Ask the user 1-3 structured questions when their decision is required. mode='deferred' (default) returns on creation—${deferredStep}. Use mode='sync' only when blocked (sync may expire). Cancellation is not consent.`,
    inputSchema: questionToolInputSchema,
    outputSchema: z.discriminatedUnion("mode", [
      z.strictObject({
        mode: z.literal("deferred"),
        status: z.literal("accepted"),
        questionCallId: z.string(),
      }),
      z.strictObject({
        mode: z.literal("sync"),
        status: z.literal("answered"),
        questionCallId: z.string(),
        answers: questionAnswersSchema,
      }),
    ]),
    execute: async (input, { abortSignal, context, toolCallId }) => {
      const decoded = questionRequestContextSchema.safeParse(context);
      if (!decoded.success) {
        return adaptToolResultToHost(
          Result.err(
            new QuestionUnavailable({
              message: "question requires an authenticated supported surface request",
            }),
          ),
        );
      }
      const request = decoded.data;
      const reportActivity = request.metadata?.onActivity;
      if (
        request.requestInitiatorSessionId !== request.sessionId ||
        request.requestInitiator.platform !== request.requestClient ||
        (request.currentTurnMessageRef &&
          request.currentTurnMessageRef.platform !== request.requestClient)
      ) {
        return adaptToolResultToHost(
          Result.err(
            new QuestionUnavailable({
              message: "question request origin does not match the active session",
            }),
          ),
        );
      }
      const result = await service.begin({
        mode: input.mode ?? "deferred",
        platform: request.requestClient,
        requestDeliveryId: request.requestDeliveryId,
        requestId: request.requestId,
        toolCallId,
        sessionId:
          request.requestClient === "native"
            ? nativeThreadId(request.sessionId)
            : request.sessionId,
        userId: request.currentTurnUserId ?? request.requestInitiator.userId,
        ...(request.currentTurnMessageRef ? { replyTo: request.currentTurnMessageRef } : {}),
        questions: { questions: input.questions },
        signal: abortSignal,
        ...(reportActivity ? { onActivity: () => reportActivity("tool") } : {}),
      });
      const handle = adaptToolResultToHost(result);
      if (handle.mode === "deferred")
        return {
          mode: "deferred" as const,
          status: "accepted" as const,
          questionCallId: handle.questionCallId,
        };
      return {
        mode: "sync" as const,
        status: "answered" as const,
        questionCallId: handle.questionCallId,
        answers: adaptToolResultToHost(await handle.completion),
      };
    },
  });
}
