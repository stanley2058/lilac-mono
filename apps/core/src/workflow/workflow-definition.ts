import { createHash } from "node:crypto";
import { z } from "zod";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import {
  jsonObjectSchema,
  compareCodeUnits,
  normalizeWorkflowResourcePolicyResult,
  workflowLimitsSchema,
  workflowMetadataSchema,
  type JsonObject,
  type JsonValue,
  type WorkflowResourcePolicy,
  type WorkflowLimits,
  type WorkflowMetadata,
} from "./workflow-domain";
import {
  REMOVED_AGENT_OPTIONS,
  workflowPipelineOptionsSchema,
  workflowRequestedAgentOptionsSchema,
  workflowWaitForReplyOptionsSchema,
} from "./workflow-operation-policy";
import { parseWorkflowDefinition, type WorkflowHostCallOptions } from "./workflow-parser";

export const WORKFLOW_RUNTIME_VERSION = "lilac-workflow-js-v4";
export const MAX_WORKFLOW_SOURCE_BYTES = 256 * 1024;
export const MAX_WORKFLOW_INPUT_BYTES = 256 * 1024;

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const WORKFLOW_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SCHEMA_DEPTH = 16;
const MAX_SCHEMA_PROPERTIES = 256;
const MAX_SCHEMA_ENUM_VALUES = 256;
const MAX_SCHEMA_STRING_LENGTH = 16_384;
const REMOVED_REVISION_AGENT_FIELDS = [
  "profiles",
  "models",
  "reasoning",
  "allowedRoots",
  "tools",
  "executables",
  "editing",
  "delegation",
] as const;

export const workflowDefinitionNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(WORKFLOW_NAME_PATTERN, "workflow name must use strict lowercase kebab-case");

const jsonPrimitiveSchema = z.union([z.null(), z.boolean(), z.number(), z.string()]);
const sensitiveSchema = z.boolean().optional();

type WorkflowJsonSchema =
  | {
      type: "object";
      properties: Record<string, WorkflowJsonSchema>;
      required?: string[];
      additionalProperties?: false;
      description?: string;
      sensitive?: boolean;
    }
  | {
      type: "array";
      items: WorkflowJsonSchema;
      minItems?: number;
      maxItems?: number;
      description?: string;
      sensitive?: boolean;
    }
  | {
      type: "string";
      enum?: JsonValue[];
      const?: JsonValue;
      minLength?: number;
      maxLength?: number;
      description?: string;
      sensitive?: boolean;
    }
  | {
      type: "number" | "integer";
      enum?: JsonValue[];
      const?: JsonValue;
      minimum?: number;
      maximum?: number;
      description?: string;
      sensitive?: boolean;
    }
  | {
      type: "boolean" | "null";
      enum?: JsonValue[];
      const?: JsonValue;
      description?: string;
      sensitive?: boolean;
    };

const workflowJsonSchema: z.ZodType<WorkflowJsonSchema> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("object"),
      properties: z.record(z.string(), workflowJsonSchema).default({}),
      required: z.array(z.string()).max(MAX_SCHEMA_PROPERTIES).optional(),
      additionalProperties: z.literal(false).optional(),
      description: z.string().max(MAX_SCHEMA_STRING_LENGTH).optional(),
      sensitive: sensitiveSchema,
    }),
    z.strictObject({
      type: z.literal("array"),
      items: workflowJsonSchema,
      minItems: z.number().int().nonnegative().max(10_000).optional(),
      maxItems: z.number().int().nonnegative().max(10_000).optional(),
      description: z.string().max(MAX_SCHEMA_STRING_LENGTH).optional(),
      sensitive: sensitiveSchema,
    }),
    z.strictObject({
      type: z.literal("string"),
      enum: z.array(jsonPrimitiveSchema).max(MAX_SCHEMA_ENUM_VALUES).optional(),
      const: jsonPrimitiveSchema.optional(),
      minLength: z.number().int().nonnegative().max(MAX_SCHEMA_STRING_LENGTH).optional(),
      maxLength: z.number().int().nonnegative().max(MAX_SCHEMA_STRING_LENGTH).optional(),
      description: z.string().max(MAX_SCHEMA_STRING_LENGTH).optional(),
      sensitive: sensitiveSchema,
    }),
    z.strictObject({
      type: z.enum(["number", "integer"]),
      enum: z.array(jsonPrimitiveSchema).max(MAX_SCHEMA_ENUM_VALUES).optional(),
      const: jsonPrimitiveSchema.optional(),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
      description: z.string().max(MAX_SCHEMA_STRING_LENGTH).optional(),
      sensitive: sensitiveSchema,
    }),
    z.strictObject({
      type: z.enum(["boolean", "null"]),
      enum: z.array(jsonPrimitiveSchema).max(MAX_SCHEMA_ENUM_VALUES).optional(),
      const: jsonPrimitiveSchema.optional(),
      description: z.string().max(MAX_SCHEMA_STRING_LENGTH).optional(),
      sensitive: sensitiveSchema,
    }),
  ]),
);

const sourceResourcePolicySchema = z.strictObject({
  agents: z.strictObject({
    maxConcurrent: z.number().int().min(1).max(64),
    maxTotal: z.number().int().min(1).max(10_000),
  }),
  waits: z
    .array(z.enum(["reply", "sleep"]))
    .max(16)
    .default([]),
  maxNestingDepth: z.number().int().min(1).max(64).default(8),
  operationIdleTimeoutMs: z
    .number()
    .int()
    .min(1_000)
    .max(24 * 60 * 60 * 1_000)
    .default(10 * 60 * 1_000),
});

const sourceLimitsSchema = workflowLimitsSchema
  .partial()
  .strict()
  .transform((limits) => ({
    maxSourceBytes: limits.maxSourceBytes ?? MAX_WORKFLOW_SOURCE_BYTES,
    maxInputBytes: limits.maxInputBytes ?? MAX_WORKFLOW_INPUT_BYTES,
    maxOperationOutputBytes: limits.maxOperationOutputBytes ?? 1024 * 1024,
    maxResultBytes: limits.maxResultBytes ?? 1024 * 1024,
  }))
  .pipe(
    workflowLimitsSchema.extend({
      maxSourceBytes: z.number().int().positive().max(MAX_WORKFLOW_SOURCE_BYTES),
      maxInputBytes: z.number().int().positive().max(MAX_WORKFLOW_INPUT_BYTES),
      maxOperationOutputBytes: z
        .number()
        .int()
        .positive()
        .max(16 * 1024 * 1024),
      maxResultBytes: z
        .number()
        .int()
        .positive()
        .max(16 * 1024 * 1024),
    }),
  );

export type ValidatedWorkflowDefinition = {
  metadata: WorkflowMetadata;
  inputSchema: JsonObject;
  resources: WorkflowResourcePolicy;
  limits: WorkflowLimits;
  sensitiveFields: string[];
  sourceSha256: string;
  inputSchemaSha256: string;
  resourcePolicySha256: string;
  validationSummary: string;
};

export class WorkflowDefinitionInvalid extends TaggedError("WorkflowDefinitionInvalid")<{
  readonly message: string;
}> {}

export class WorkflowArgumentsInvalid extends TaggedError("WorkflowArgumentsInvalid")<{
  readonly message: string;
}> {}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value)
    .sort(compareCodeUnits)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`)
    .join(",")}}`;
}

export function canonicalJsonSha256(value: JsonValue): string {
  return sha256(canonicalJson(value));
}

type WorkflowValidationState = { error: string | null };

function failValidation(state: WorkflowValidationState, message: string): void {
  state.error ??= message;
}

type HostCallOptionRules = {
  readonly allowed: ReadonlySet<string>;
  readonly removed: ReadonlySet<string>;
  readonly required: readonly string[];
  readonly schema: z.ZodType;
  readonly partialSchema: z.ZodType;
};

const HOST_CALL_OPTION_RULES: Record<WorkflowHostCallOptions["call"], HostCallOptionRules> = {
  agent: {
    allowed: new Set(["profile", "model", "reasoning", "options", "cwd", "label"]),
    removed: new Set(REMOVED_AGENT_OPTIONS),
    required: ["profile"],
    schema: workflowRequestedAgentOptionsSchema,
    partialSchema: workflowRequestedAgentOptionsSchema.partial(),
  },
  pipeline: {
    allowed: new Set(["concurrency"]),
    removed: new Set(),
    required: [],
    schema: workflowPipelineOptionsSchema,
    partialSchema: workflowPipelineOptionsSchema,
  },
  waitForReply: {
    allowed: new Set(["prompt", "platform", "channelId", "messageId", "fromUserId", "timeoutMs"]),
    removed: new Set(),
    required: [],
    schema: workflowWaitForReplyOptionsSchema,
    partialSchema: workflowWaitForReplyOptionsSchema,
  },
};

function assertHostCallOptions(
  options: WorkflowHostCallOptions,
  state: WorkflowValidationState,
): void {
  const rules = HOST_CALL_OPTION_RULES[options.call];
  for (const name of options.names) {
    if (rules.removed.has(name)) {
      failValidation(
        state,
        `Workflow agent option '${name}' was removed; migrate to profile-native agent() options`,
      );
      return;
    }
    if (!rules.allowed.has(name)) {
      failValidation(state, `Unknown workflow ${options.call} option: ${name}`);
      return;
    }
  }
  const missing = rules.required.find((name) => !options.names.includes(name));
  if (missing && !options.hasDynamicShape) {
    failValidation(state, `Workflow ${options.call} options require '${missing}'`);
    return;
  }
  const isPartial = options.hasDynamicShape || options.hasDynamicValue;
  const parsed = (isPartial ? rules.partialSchema : rules.schema).safeParse(options.values);
  if (parsed.success) return;
  const issue = parsed.error.issues[0];
  const path = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
  failValidation(state, `Invalid workflow ${options.call} options${path}: ${issue?.message}`);
}

function readStaticMetadata(source: string): ResultType<JsonObject, WorkflowDefinitionInvalid> {
  const invalid = (message: string) => new WorkflowDefinitionInvalid({ message });
  const parsed = parseWorkflowDefinition(source);
  if (parsed.isErr()) return Result.err(invalid(parsed.error));
  const { hostCallOptions, metadata, error } = parsed.value;
  const state: WorkflowValidationState = { error: null };
  for (const options of hostCallOptions) {
    assertHostCallOptions(options, state);
    if (state.error) return Result.err(invalid(state.error));
  }
  return metadata
    ? Result.ok(metadata)
    : Result.err(invalid(error ?? "Workflow metadata is invalid"));
}

function matchesWorkflowSchemaType(type: WorkflowJsonSchema["type"], value: JsonValue): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
  }
}

function assertSchemaBounds(
  schema: WorkflowJsonSchema,
  state: WorkflowValidationState,
  depth = 0,
): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    failValidation(state, `Input schema exceeds depth ${MAX_SCHEMA_DEPTH}`);
    return;
  }
  if (schema.type === "object") {
    const entries = Object.entries(schema.properties);
    if (entries.length > MAX_SCHEMA_PROPERTIES) {
      failValidation(state, `Input schema exceeds ${MAX_SCHEMA_PROPERTIES} properties`);
      return;
    }
    for (const [key, child] of entries) {
      if (FORBIDDEN_KEYS.has(key)) {
        failValidation(state, `Forbidden input schema property: ${key}`);
        return;
      }
      assertSchemaBounds(child, state, depth + 1);
      if (state.error) return;
    }
  } else if (schema.type === "array") {
    assertSchemaBounds(schema.items, state, depth + 1);
    if (state.error) return;
  }
  if (schema.type === "string") {
    if (
      schema.minLength !== undefined &&
      schema.maxLength !== undefined &&
      schema.minLength > schema.maxLength
    ) {
      failValidation(state, "Input schema minLength cannot exceed maxLength");
      return;
    }
  } else if (schema.type === "number" || schema.type === "integer") {
    if (
      schema.minimum !== undefined &&
      schema.maximum !== undefined &&
      schema.minimum > schema.maximum
    ) {
      failValidation(state, "Input schema minimum cannot exceed maximum");
      return;
    }
  } else if (schema.type === "array") {
    if (
      schema.minItems !== undefined &&
      schema.maxItems !== undefined &&
      schema.minItems > schema.maxItems
    ) {
      failValidation(state, "Input schema minItems cannot exceed maxItems");
      return;
    }
  }
  if (schema.type !== "object" && schema.type !== "array") {
    const matchesType = (value: JsonValue): boolean =>
      matchesWorkflowSchemaType(schema.type, value);
    if (schema.const !== undefined && !matchesType(schema.const)) {
      failValidation(state, `Input schema const must match type ${schema.type}`);
      return;
    }
    if (schema.enum?.some((value) => !matchesType(value))) {
      failValidation(state, `Input schema enum values must match type ${schema.type}`);
    }
  }
}

function normalizeInputSchema(
  schema: WorkflowJsonSchema,
  state: WorkflowValidationState,
): WorkflowJsonSchema | undefined {
  if (schema.type === "object") {
    const properties: Record<string, WorkflowJsonSchema> = {};
    for (const [key, value] of Object.entries(schema.properties).sort(([left], [right]) =>
      compareCodeUnits(left, right),
    )) {
      const normalized = normalizeInputSchema(value, state);
      if (!normalized) return undefined;
      properties[key] = normalized;
    }
    const required = [...new Set(schema.required ?? [])].sort(compareCodeUnits);
    for (const key of required) {
      if (!Object.hasOwn(properties, key)) {
        failValidation(state, `Required input property is not defined: ${key}`);
        return undefined;
      }
    }
    return {
      ...schema,
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    };
  }
  if (schema.type === "array") {
    const items = normalizeInputSchema(schema.items, state);
    return items ? { ...schema, items } : undefined;
  }
  return schema;
}

function collectSensitiveFields(schema: WorkflowJsonSchema, path: string[] = []): string[] {
  const fields = schema.sensitive && path.length > 0 ? [path.join(".")] : [];
  if (schema.type === "object") {
    for (const [key, child] of Object.entries(schema.properties)) {
      fields.push(...collectSensitiveFields(child, [...path, key]));
    }
  } else if (schema.type === "array") {
    fields.push(...collectSensitiveFields(schema.items, [...path, "*"]));
  }
  return fields.sort(compareCodeUnits);
}

function hasForbiddenJsonKey(value: JsonValue): string | null {
  if (value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = hasForbiddenJsonKey(item);
      if (found) return found;
    }
    return null;
  }
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) return key;
    const found = hasForbiddenJsonKey(child);
    if (found) return found;
  }
  return null;
}

function assertPlainJsonObjects(value: JsonValue, state: WorkflowValidationState): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) {
      assertPlainJsonObjects(item, state);
      if (state.error) return;
    }
    return;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    failValidation(state, "Workflow arguments must contain only plain JSON objects");
    return;
  }
  for (const child of Object.values(value)) {
    assertPlainJsonObjects(child, state);
    if (state.error) return;
  }
}

function addInputIssue(ctx: z.RefinementCtx, path: PropertyKey[], message: string): void {
  ctx.addIssue({ code: "custom", path, message });
}

function validateSchemaValue(
  schema: WorkflowJsonSchema,
  value: JsonValue,
  ctx: z.RefinementCtx,
  path: PropertyKey[],
): void {
  const expected = schema.type;
  const matches = matchesWorkflowSchemaType(expected, value);
  if (!matches) {
    addInputIssue(ctx, path, `expected ${expected}`);
    return;
  }
  if (
    schema.type !== "object" &&
    schema.type !== "array" &&
    schema.const !== undefined &&
    canonicalJson(value) !== canonicalJson(schema.const)
  ) {
    addInputIssue(ctx, path, "value does not match const");
  }
  if (
    schema.type !== "object" &&
    schema.type !== "array" &&
    schema.enum &&
    !schema.enum.some((candidate) => canonicalJson(candidate) === canonicalJson(value))
  ) {
    addInputIssue(ctx, path, "value is not in enum");
  }
  if (
    schema.type === "object" &&
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  ) {
    for (const required of schema.required ?? []) {
      if (!Object.hasOwn(value, required))
        addInputIssue(ctx, [...path, required], "required property is missing");
    }
    for (const [key, child] of Object.entries(value)) {
      const childSchema = schema.properties[key];
      if (!childSchema) addInputIssue(ctx, [...path, key], "unknown property");
      else validateSchemaValue(childSchema, child, ctx, [...path, key]);
    }
  } else if (schema.type === "array" && Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems)
      addInputIssue(ctx, path, `requires at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      addInputIssue(ctx, path, `allows at most ${schema.maxItems} items`);
    value.forEach((item, index) => validateSchemaValue(schema.items, item, ctx, [...path, index]));
  } else if (schema.type === "string" && typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength)
      addInputIssue(ctx, path, `requires at least ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength)
      addInputIssue(ctx, path, `allows at most ${schema.maxLength} characters`);
  } else if ((schema.type === "number" || schema.type === "integer") && typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum)
      addInputIssue(ctx, path, `must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum)
      addInputIssue(ctx, path, `must be at most ${schema.maximum}`);
  }
}

export function validateWorkflowArgsUnchecked(params: {
  inputSchema: JsonObject;
  args: unknown;
  maxInputBytes: number;
}): ResultType<JsonObject, WorkflowArgumentsInvalid> {
  const parsedArgs = jsonObjectSchema.safeParse(params.args);
  if (!parsedArgs.success) {
    return Result.err(
      new WorkflowArgumentsInvalid({
        message: parsedArgs.error.issues[0]?.message ?? "Workflow arguments are invalid",
      }),
    );
  }
  const args = parsedArgs.data;
  const state: WorkflowValidationState = { error: null };
  assertPlainJsonObjects(args, state);
  if (state.error) return Result.err(new WorkflowArgumentsInvalid({ message: state.error }));
  const forbiddenKey = hasForbiddenJsonKey(args);
  if (forbiddenKey) {
    return Result.err(
      new WorkflowArgumentsInvalid({ message: `Forbidden workflow argument key: ${forbiddenKey}` }),
    );
  }
  const bytes = Buffer.byteLength(canonicalJson(args), "utf8");
  if (bytes > params.maxInputBytes) {
    const [largest] = Object.entries(args)
      .map(([name, value]) => ({ name, bytes: Buffer.byteLength(canonicalJson(value), "utf8") }))
      .toSorted((left, right) => right.bytes - left.bytes);
    const detail = largest ? `. The largest is '${largest.name}' with ${largest.bytes} bytes` : "";
    return Result.err(
      new WorkflowArgumentsInvalid({
        message: `Workflow arguments exceed ${params.maxInputBytes} bytes${detail}`,
      }),
    );
  }
  const parsedSchema = workflowJsonSchema.safeParse(params.inputSchema);
  if (!parsedSchema.success) {
    return Result.err(
      new WorkflowArgumentsInvalid({
        message: parsedSchema.error.issues[0]?.message ?? "Workflow input schema is invalid",
      }),
    );
  }
  const validated = jsonObjectSchema
    .superRefine((value, ctx) => validateSchemaValue(parsedSchema.data, value, ctx, []))
    .safeParse(args);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const location = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return Result.err(
      new WorkflowArgumentsInvalid({
        message: `${location}${issue?.message ?? "Workflow arguments are invalid"}`,
      }),
    );
  }
  return Result.ok(validated.data);
}

export function validateWorkflowSourceUnchecked(params: {
  name: string;
  source: string;
}): ResultType<ValidatedWorkflowDefinition, WorkflowDefinitionInvalid> {
  return Result.gen(function* () {
    const invalid = (message: string): ResultType<never, WorkflowDefinitionInvalid> =>
      Result.err(new WorkflowDefinitionInvalid({ message }));
    const parsedName = workflowDefinitionNameSchema.safeParse(params.name);
    if (!parsedName.success) {
      return invalid(parsedName.error.issues[0]?.message ?? "Workflow name is invalid");
    }
    const name = parsedName.data;
    const sourceBytes = Buffer.byteLength(params.source, "utf8");
    if (sourceBytes > MAX_WORKFLOW_SOURCE_BYTES) {
      return invalid(`Workflow source exceeds ${MAX_WORKFLOW_SOURCE_BYTES} bytes`);
    }
    const state: WorkflowValidationState = { error: null };
    const raw = yield* readStaticMetadata(params.source);
    const parsedMetadata = workflowMetadataSchema.safeParse({
      name: raw.name,
      description: raw.description,
    });
    if (!parsedMetadata.success) {
      return invalid(parsedMetadata.error.issues[0]?.message ?? "Workflow metadata is invalid");
    }
    const metadata = parsedMetadata.data;
    if (metadata.name !== name)
      return invalid(`Workflow metadata name must match filename: ${name}`);
    const inputResult = workflowJsonSchema.safeParse(raw.input);
    if (!inputResult.success) {
      return invalid(inputResult.error.issues[0]?.message ?? "Workflow input schema is invalid");
    }
    const parsedInput = inputResult.data;
    if (parsedInput.type !== "object")
      return invalid("Workflow input schema root must have type object");
    assertSchemaBounds(parsedInput, state);
    if (state.error) return invalid(state.error);
    const normalizedInput = normalizeInputSchema(parsedInput, state);
    if (!normalizedInput || state.error)
      return invalid(state.error ?? "Workflow input schema is invalid");
    const parsedInputSchema = jsonObjectSchema.safeParse(normalizedInput);
    if (!parsedInputSchema.success) {
      return invalid(
        parsedInputSchema.error.issues[0]?.message ?? "Workflow input schema is invalid",
      );
    }
    const inputSchema = parsedInputSchema.data;
    const rawResources = jsonObjectSchema.safeParse(raw.resources);
    if (rawResources.success) {
      if ("maxWallTimeMs" in rawResources.data) {
        return invalid(
          "Workflow revision field 'resources.maxWallTimeMs' was removed; workflows no longer have a wall-time limit",
        );
      }
      if ("safety" in rawResources.data) {
        return invalid(
          "Workflow revision field 'resources.safety' was removed; delete it from the workflow definition",
        );
      }
      const rawAgents = jsonObjectSchema.safeParse(rawResources.data["agents"]);
      const removedAgentField = rawAgents.success
        ? REMOVED_REVISION_AGENT_FIELDS.find((field) => field in rawAgents.data)
        : undefined;
      if (removedAgentField) {
        return invalid(
          `Workflow revision field 'agents.${removedAgentField}' was removed; migrate to profile-native agent() options`,
        );
      }
      const removedTopLevel = ["level2", "surfaces"].find((field) => field in rawResources.data);
      if (removedTopLevel) {
        return invalid(
          `Workflow revision field '${removedTopLevel}' was removed; profiles now own agent tool access`,
        );
      }
    }
    const rawLimits = jsonObjectSchema.safeParse(raw.limits ?? {});
    if (rawLimits.success && "maxRuntimeMemoryBytes" in rawLimits.data) {
      return invalid(
        "Workflow revision field 'limits.maxRuntimeMemoryBytes' was removed; delete it from the workflow definition",
      );
    }
    const sourceResources = sourceResourcePolicySchema.safeParse(raw.resources);
    if (!sourceResources.success) {
      return invalid(sourceResources.error.issues[0]?.message ?? "Workflow resources are invalid");
    }
    const resources = yield* normalizeWorkflowResourcePolicyResult(sourceResources.data).mapError(
      (error) => new WorkflowDefinitionInvalid({ message: error.message }),
    );
    const limitsResult = sourceLimitsSchema.safeParse(raw.limits ?? {});
    if (!limitsResult.success) {
      return invalid(limitsResult.error.issues[0]?.message ?? "Workflow limits are invalid");
    }
    const limits = limitsResult.data;
    if (sourceBytes > limits.maxSourceBytes) {
      return invalid(
        `Workflow source exceeds its declared maxSourceBytes (${limits.maxSourceBytes})`,
      );
    }
    const sourceSha256 = sha256(params.source);
    const inputSchemaSha256 = canonicalJsonSha256(inputSchema);
    const policyJson = jsonObjectSchema.safeParse({ resources, limits });
    if (!policyJson.success) return invalid("Workflow resource policy is not canonical JSON");
    const resourcePolicySha256 = canonicalJsonSha256(policyJson.data);
    const sensitiveFields = collectSensitiveFields(normalizedInput);
    const validationSummary = [
      `${metadata.name}: ${metadata.description}`,
      `Agents: max=${resources.agents.maxConcurrent}/${resources.agents.maxTotal}`,
      `Waits: ${resources.waits.join(",") || "none"}`,
      `Limits: input=${limits.maxInputBytes} bytes`,
      `Sensitive inputs: ${sensitiveFields.join(", ") || "none declared"}`,
    ].join("\n");

    return Result.ok({
      metadata,
      inputSchema,
      resources,
      limits,
      sensitiveFields,
      sourceSha256,
      inputSchemaSha256,
      resourcePolicySha256,
      validationSummary,
    });
  });
}
