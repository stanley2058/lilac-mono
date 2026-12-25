import { secretFieldSchema, secretRequestContentSchema } from "@stanley2058/lilac-client-protocol";
import { nativeThreadId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import type { NativeSecretRequestPort } from "@stanley2058/lilac-surface-native/tool-port";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";
import { tool } from "ai";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

export class SecretRequestUnavailable extends TaggedError("SecretRequestUnavailable")<{
  readonly message: string;
}> {}

const secretRequestContextSchema = z.object({
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  currentTurnUserId: z.string().min(1).optional(),
  requestInitiator: z.object({ platform: z.literal("native"), userId: z.string().min(1) }),
});

const requestSecretInputSchema = z.strictObject({
  label: secretRequestContentSchema.shape.label.describe(
    'What the user provides, such as "npm token" or "Staging login".',
  ),
  reason: secretRequestContentSchema.shape.reason.describe(
    "One or two sentences telling the user what you will use it for.",
  ),
  url: secretRequestContentSchema.shape.url.describe(
    "Page where the user can create or copy the value.",
  ),
  fields: z
    .array(
      secretFieldSchema.extend({
        name: secretFieldSchema.shape.name.describe("Key of this value's file in the result."),
        secret: secretFieldSchema.shape.secret
          .default(true)
          .describe(
            "Set false for a value that is safe to show, such as a username. Shown unmasked while typing and left unredacted in Bash output.",
          ),
      }),
    )
    .min(1)
    .max(8)
    .refine((fields) => new Set(fields.map((field) => field.name)).size === fields.length, {
      message: "Field names must be unique",
    })
    .optional()
    .describe(
      'One entry per value when several belong together, such as a username and password. Omit for a single value, whose file is returned as "secret".',
    ),
});

export function formatRequestSecretToolArgs(input: unknown): string {
  const decoded = requestSecretInputSchema.safeParse(input);
  return decoded.success ? decoded.data.label : "";
}

export function createRequestSecretTool(requestSecret: NativeSecretRequestPort) {
  return tool({
    description: [
      "Prompt the user for a password, API key, token, or login in a masked form; returns one private file path per value.",
      "Reuse files from an earlier call. Ask again only when a file is missing or its value was rejected.",
      "This blocks for up to 10 minutes, so finish independent work first.",
      "Only local Bash can read these files. Pass each file straight into the command that uses it, such as `curl -H \"Authorization: Bearer $(cat <file>)\"` or `sudo -S -p '' <cmd> < <file>`, keeping each secret in its file rather than printing or copying it.",
      "To use a value on another host, run `ssh <host> <cmd> < <file>` from a local cwd.",
    ].join("\n"),
    inputSchema: requestSecretInputSchema,
    outputSchema: z.discriminatedUnion("status", [
      z.strictObject({
        status: z.literal("saved"),
        files: z.record(z.string(), z.string()),
        note: z.string(),
      }),
      z.strictObject({ status: z.enum(["declined", "cancelled", "expired"]), note: z.string() }),
    ]),
    execute: async ({ fields, ...content }, { abortSignal, context }) => {
      const decoded = secretRequestContextSchema.safeParse(context);
      if (!decoded.success)
        return adaptToolResultToHost(
          Result.err(
            new SecretRequestUnavailable({
              message: "request_secret requires an authenticated native request",
            }),
          ),
        );
      const request = decoded.data;
      const outcome = adaptToolResultToHost(
        await requestSecret({
          threadId: nativeThreadId(request.sessionId),
          requestId: request.requestId,
          userId: request.currentTurnUserId ?? request.requestInitiator.userId,
          content: {
            ...content,
            fields: fields ?? [{ name: "secret", label: content.label, secret: true }],
          },
          signal: abortSignal,
        }),
      );
      if (outcome.status !== "saved")
        return {
          status: outcome.status,
          note: "Continue without it, or tell the user what is blocked and wait for them before calling request_secret again.",
        };
      return {
        status: outcome.status,
        files: outcome.files,
        note: "Each file expires 2 hours after the last Bash command that names it, or 24 hours after creation.",
      };
    },
  });
}
