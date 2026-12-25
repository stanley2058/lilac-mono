import { z } from "zod";

export const secretFieldSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  label: z.string().trim().min(1).max(80),
  secret: z.boolean(),
});
export type SecretField = z.infer<typeof secretFieldSchema>;

export const secretRequestContentSchema = z.strictObject({
  label: z.string().trim().min(1).max(80),
  reason: z.string().trim().min(1).max(1000),
  url: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional(),
  fields: z.array(secretFieldSchema).min(1).max(8),
});
export type SecretRequestContent = z.infer<typeof secretRequestContentSchema>;

/** The values themselves never enter a thread. */
export const nativeSecretRequestSchema = secretRequestContentSchema.pick({ label: true }).extend({
  secretRequestId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(512),
  respondentId: z.string().min(1).max(256),
  historyGeneration: z.number().int().nonnegative(),
  view: z.discriminatedUnion("state", [
    secretRequestContentSchema.omit({ label: true }).extend({ state: z.literal("pending") }),
    z.strictObject({ state: z.enum(["saved", "declined", "cancelled", "expired"]) }),
  ]),
});
export type NativeSecretRequest = z.infer<typeof nativeSecretRequestSchema>;
export type PendingSecretRequest = NativeSecretRequest & {
  view: Extract<NativeSecretRequest["view"], { state: "pending" }>;
};
export function isPendingSecretRequest(
  request: NativeSecretRequest,
): request is PendingSecretRequest {
  return request.view.state === "pending";
}

export const secretRequestAnswerSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("save"),
    /** Keyed by field name. */
    values: z.record(secretFieldSchema.shape.name, z.string().min(1).max(4096)),
  }),
  z.strictObject({ kind: z.literal("decline") }),
]);
export type SecretRequestAnswer = z.infer<typeof secretRequestAnswerSchema>;
