import { TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

import type { SurfaceOperationError } from "./adapter";
import type { MsgRefFor } from "./types";

export const questionOptionSchema = z.strictObject({
  id: z.string().min(1).max(80).describe("Unique within question."),
  label: z.string().min(1).max(100),
  description: z.string().min(1).max(1_000).describe("Effect or trade-off."),
});

const QUESTION_PROMPT_TEXT_MAX_LENGTH = 3_900;

export const questionDefinitionSchema = z
  .strictObject({
    id: z.string().min(1).max(80).describe("Unique within call."),
    header: z.string().min(1).max(80).describe("Short card heading."),
    question: z
      .string()
      .min(1)
      .max(2_000)
      .describe("Prompt (rendered card including formatting <= 3900 chars)."),
    options: z
      .array(questionOptionSchema)
      .min(2)
      .max(3)
      .describe("Mutually exclusive, recommended first; omit 'Other' (UI adds custom input)."),
  })
  .superRefine((question, context) => {
    const optionTextLength = question.options.reduce(
      (length, option) => length + option.label.length + option.description.length + 8,
      0,
    );
    const separatorLength = Math.max(0, question.options.length - 1) * 2;
    const renderedLength =
      question.header.length + question.question.length + optionTextLength + separatorLength + 24;
    if (renderedLength <= QUESTION_PROMPT_TEXT_MAX_LENGTH) return;
    context.addIssue({
      code: "custom",
      path: ["question"],
      message: "Question and option text is too long for an interactive card",
    });
  });

export const questionInputSchema = z
  .strictObject({
    questions: z.array(questionDefinitionSchema).min(1).max(3).describe("Unique IDs."),
  })
  .superRefine((input, context) => {
    const questionIds = new Set<string>();
    input.questions.forEach((question, questionIndex) => {
      if (questionIds.has(question.id)) {
        context.addIssue({
          code: "custom",
          path: ["questions", questionIndex, "id"],
          message: `Duplicate question id: ${question.id}`,
        });
      }
      questionIds.add(question.id);
      const optionIds = new Set<string>();
      question.options.forEach((option, optionIndex) => {
        if (optionIds.has(option.id)) {
          context.addIssue({
            code: "custom",
            path: ["questions", questionIndex, "options", optionIndex, "id"],
            message: `Duplicate option id: ${option.id}`,
          });
        }
        optionIds.add(option.id);
      });
    });
  });

export const questionToolInputSchema = questionInputSchema.safeExtend({
  mode: z
    .enum(["deferred", "sync"])
    .optional()
    .describe("'deferred' (default) or 'sync' (blocking)."),
});

export type QuestionPlatform = "discord" | "native";

export type QuestionInput = z.output<typeof questionInputSchema>;
export type QuestionDefinition = QuestionInput["questions"][number];

export const questionAnswerSchema = z.strictObject({
  questionId: z.string().min(1),
  answer: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("option"), optionId: z.string().min(1) }),
    z.strictObject({ kind: z.literal("custom"), text: z.string().min(1).max(4_000) }),
    z.strictObject({
      kind: z.literal("message"),
      text: z.string(),
      messageId: z.string(),
      attachmentIds: z.array(z.string()),
    }),
  ]),
});

export const questionAnswersSchema = z.array(questionAnswerSchema).max(3);

export type QuestionAnswer = z.output<typeof questionAnswerSchema>;
export type QuestionAnswers = z.output<typeof questionAnswersSchema>;

export type QuestionCallState = "pending" | "answered" | "cancelled" | "interrupted" | "expired";

export type QuestionCall = {
  readonly questionCallId: string;
  readonly requestDeliveryId: string;
  readonly requestId: string;
  readonly toolCallId: string;
  readonly platform: QuestionPlatform;
  readonly mode: "deferred" | "sync";
  readonly sessionId: string;
  readonly userId: string;
  readonly input: QuestionInput;
  readonly currentIndex: number;
  readonly answers: QuestionAnswers;
  readonly messageId: string | null;
  readonly state: QuestionCallState;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type QuestionActionToken = {
  readonly tokenSha256: string;
  readonly questionIndex: number;
  readonly kind: "option" | "custom";
  readonly optionIndex: number | null;
};

export class QuestionStoreFailed extends TaggedError("QuestionStoreFailed")<{
  readonly operation: string;
  readonly code: string;
  readonly message: string;
}> {}

export class QuestionStoreCorrupt extends TaggedError("QuestionStoreCorrupt")<{
  readonly questionCallId: string;
  readonly message: string;
}> {}

export class QuestionUnavailable extends TaggedError("QuestionUnavailable")<{
  readonly message: string;
}> {}

export class QuestionPresentationFailed extends TaggedError("QuestionPresentationFailed")<{
  readonly operation: "present" | "update";
  readonly cause: SurfaceOperationError;
  readonly message: string;
}> {}

export class QuestionCancelled extends TaggedError("QuestionCancelled")<{
  readonly message: string;
}> {}

export class QuestionTimedOut extends TaggedError("QuestionTimedOut")<{
  readonly message: string;
}> {}

export class QuestionInterrupted extends TaggedError("QuestionInterrupted")<{
  readonly message: string;
}> {}

export type QuestionServiceError =
  | QuestionUnavailable
  | QuestionPresentationFailed
  | QuestionCancelled
  | QuestionTimedOut
  | QuestionInterrupted
  | QuestionStoreFailed
  | QuestionStoreCorrupt;

export type QuestionRequest = {
  readonly requestDeliveryId: string;
  readonly requestId: string;
  readonly toolCallId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly platform?: QuestionPlatform;
  readonly mode?: "deferred" | "sync";
  readonly replyTo?: MsgRefFor<QuestionPlatform>;
  readonly questions: QuestionInput;
  readonly signal?: AbortSignal;
  readonly onActivity?: () => void;
};

export type QuestionHandle = {
  readonly mode: "sync" | "deferred";
  readonly questionCallId: string;
  readonly completion: Promise<ResultType<QuestionAnswers, QuestionServiceError>>;
};
