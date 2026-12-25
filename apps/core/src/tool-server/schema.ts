import { z } from "zod";

import {
  backendVersionPayloadSchema,
  toolCallPayloadSchema,
} from "@stanley2058/lilac-plugin-runtime/tool-server-client-protocol";

const PrimaryPositionalSchema = z.object({
  field: z.string(),
  variadic: z.boolean().optional(),
});

export const BridgeListResponse = z.object({
  tools: z.array(
    z.object({
      callableId: z.string(),
      name: z.string(),
      description: z.string(),
      shortInput: z.array(z.string()),
      primaryPositional: PrimaryPositionalSchema.optional(),
      hidden: z.boolean().optional(),
    }),
  ),
});

export const BridgeVersionResponse = backendVersionPayloadSchema.extend({
  startedAt: z.number(),
  pid: z.number(),
});

export const BridgeFnRequest = z.object({
  callableId: z.string(),
  input: z.record(z.string(), z.unknown()),
});

export const BridgeFnResponse = toolCallPayloadSchema;
