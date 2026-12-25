import { createHash } from "node:crypto";

import type { ModelMessage } from "ai";
import { Result, TaggedError, type Result as ResultType } from "better-result";
import { z } from "zod";

import { isRecord } from "@stanley2058/lilac-utils/runtime-utils";

import {
  captureAgentOperation,
  rethrowAgentPanic,
  type OpaqueAgentValue,
} from "./failure-adapters";

const CANONICAL_HEAD_HASH_VERSION = 1 as const;
const CANONICAL_HEAD_HASH_DOMAIN = "lilac:canonical-head:v1" as const;
const EXECUTION_SCOPE_HASH_VERSION = 1 as const;
const EXECUTION_SCOPE_HASH_DOMAIN = "lilac:execution-scope:v1" as const;

export const historyProviderFamilySchema = z.enum(["claude-code", "ai-sdk"]);
export type HistoryProviderFamily = z.infer<typeof historyProviderFamilySchema>;

export type HistoryProviderState = {
  readonly lastFamily: HistoryProviderFamily;
  readonly containsCrossFamilyTurns: boolean;
};

export const historyProviderStateSchema: z.ZodType<HistoryProviderState> = z.strictObject({
  lastFamily: historyProviderFamilySchema,
  containsCrossFamilyTurns: z.boolean(),
});

export type PreviousHistoryProviderState =
  | HistoryProviderState
  | "empty-history"
  | "unknown-populated-history";

export type ResolvedHistoryProviderDescriptor = {
  readonly type: string;
};

export function classifyHistoryProviderFamily(
  provider: ResolvedHistoryProviderDescriptor,
): HistoryProviderFamily {
  return provider.type === "claude-code" ? "claude-code" : "ai-sdk";
}

export function advanceHistoryProviderState(
  previous: PreviousHistoryProviderState,
  nextFamily: HistoryProviderFamily,
): HistoryProviderState {
  if (previous === "empty-history") {
    return { lastFamily: nextFamily, containsCrossFamilyTurns: false };
  }
  if (previous === "unknown-populated-history") {
    return { lastFamily: nextFamily, containsCrossFamilyTurns: true };
  }
  return {
    lastFamily: nextFamily,
    containsCrossFamilyTurns:
      previous.containsCrossFamilyTurns || previous.lastFamily !== nextFamily,
  };
}

export type CanonicalJsonValue =
  | { readonly type: "null" }
  | { readonly type: "boolean"; readonly value: boolean }
  | { readonly type: "number"; readonly value: number }
  | { readonly type: "string"; readonly value: string }
  | { readonly type: "array"; readonly items: readonly CanonicalJsonValue[] }
  | {
      readonly type: "object";
      readonly entries: readonly {
        readonly key: string;
        readonly value: CanonicalJsonValue;
      }[];
    };

export type CanonicalFileIdentityV1 = {
  readonly algorithm: "sha256";
  readonly kind: "content" | "location" | "reference";
  readonly digest: string;
};

export type CanonicalContentPartV1 =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "file";
      readonly mediaType: string;
      readonly filename?: string;
      readonly identity: CanonicalFileIdentityV1;
    }
  | {
      readonly type: "tool-call";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: CanonicalJsonValue;
      readonly providerExecuted: boolean;
    }
  | {
      readonly type: "tool-result";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly outcome: HistoricalToolOutcome;
      readonly output?: CanonicalJsonValue;
      readonly providerExecuted: boolean;
    }
  | {
      readonly type: "tool-approval-request";
      readonly approvalId: string;
      readonly toolCallId: string;
      readonly automatic: boolean;
    }
  | {
      readonly type: "tool-approval-response";
      readonly approvalId: string;
      readonly approved: boolean;
      readonly reason?: string;
      readonly providerExecuted: boolean;
    };

export type CanonicalMessageV1 = {
  readonly role: ModelMessage["role"];
  readonly content: readonly CanonicalContentPartV1[];
};

export type CanonicalHeadProjectionV1 = {
  readonly version: typeof CANONICAL_HEAD_HASH_VERSION;
  readonly messages: readonly CanonicalMessageV1[];
};

export type CanonicalHeadHashV1Result = {
  readonly version: typeof CANONICAL_HEAD_HASH_VERSION;
  readonly domain: typeof CANONICAL_HEAD_HASH_DOMAIN;
  readonly hash: string;
  readonly serialized: string;
  readonly projection: CanonicalHeadProjectionV1;
};

export type ExecutionScopeHashInputV1 = {
  readonly canonicalCwd: string;
  readonly providerIdentity: string;
  readonly nativeStorageNamespaceIdentity: string;
  readonly nativeExecutableConfigIdentity: string;
  readonly profile: string;
  readonly safetyMode: string;
  readonly effectiveAuthorityFingerprint: string;
  readonly systemPolicyFingerprint: string;
  readonly effectiveToolMcpAuthorityFingerprint: string;
};

export const executionScopeHashInputV1Schema: z.ZodType<ExecutionScopeHashInputV1> = z.strictObject(
  {
    canonicalCwd: z.string().min(1),
    providerIdentity: z.string().min(1),
    nativeStorageNamespaceIdentity: z.string().min(1),
    nativeExecutableConfigIdentity: z.string().min(1),
    profile: z.string().min(1),
    safetyMode: z.string().min(1),
    effectiveAuthorityFingerprint: z.string().min(1),
    systemPolicyFingerprint: z.string().min(1),
    effectiveToolMcpAuthorityFingerprint: z.string().min(1),
  },
);

export type ExecutionScopeProjectionV1 = {
  readonly version: typeof EXECUTION_SCOPE_HASH_VERSION;
  readonly scope: ExecutionScopeHashInputV1;
};

export type ExecutionScopeHashV1Result = {
  readonly version: typeof EXECUTION_SCOPE_HASH_VERSION;
  readonly domain: typeof EXECUTION_SCOPE_HASH_DOMAIN;
  readonly hash: string;
  readonly serialized: string;
  readonly projection: ExecutionScopeProjectionV1;
};

export type HistoricalToolOutcome = "success" | "error" | "denied" | "unknown";

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function domainHash(domain: string, serialized: string): string {
  return createHash("sha256").update(domain).update("\0").update(serialized).digest("hex");
}

function utf16Compare(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

const strictJsonPrimitiveSchema = z.union([z.null(), z.boolean(), z.number(), z.string()]);
type StrictJsonValue =
  | z.infer<typeof strictJsonPrimitiveSchema>
  | StrictJsonValue[]
  | { readonly [key: string]: StrictJsonValue };

class CanonicalJsonInvalid extends TaggedError("CanonicalJsonInvalid")<{
  readonly message: string;
}> {}

function signalCanonicalJsonInvalid(error: CanonicalJsonInvalid | OpaqueAgentValue): never {
  if (error instanceof CanonicalJsonInvalid) throw new TypeError(error.message);
  throw error;
}

function resultOutcome<T, E>(
  result: ResultType<T, E>,
): { ok: true; value: T } | { ok: false; error: E } {
  return result.match<{ ok: true; value: T } | { ok: false; error: E }>({
    ok: (value) => ({ ok: true, value }),
    err: (error) => ({ ok: false, error }),
  });
}

function parseStrictJsonValue(
  value: unknown,
  ancestors = new WeakSet<object>(),
): ResultType<StrictJsonValue, CanonicalJsonInvalid> {
  const primitive = strictJsonPrimitiveSchema.safeParse(value);
  if (primitive.success) {
    return Result.ok(
      typeof primitive.data === "number" && Object.is(primitive.data, -0) ? 0 : primitive.data,
    );
  }
  if (!Array.isArray(value) && !isRecord(value)) {
    return Result.err(
      new CanonicalJsonInvalid({ message: "Canonical values must be strict JSON" }),
    );
  }
  if (ancestors.has(value)) {
    return Result.err(
      new CanonicalJsonInvalid({ message: "Canonical JSON values must not contain cycles" }),
    );
  }
  ancestors.add(value);
  const parsedValue = captureAgentOperation(() => {
    if (Array.isArray(value)) {
      const result: StrictJsonValue[] = [];
      for (const item of value) {
        const parsed = resultOutcome(parseStrictJsonValue(item, ancestors));
        if (!parsed.ok) return Result.err(parsed.error);
        result.push(parsed.value);
      }
      return Result.ok(result);
    }
    const prototype = Object.getPrototypeOf(value);
    if (
      (prototype !== Object.prototype && prototype !== null) ||
      typeof value["toJSON"] === "function"
    ) {
      return Result.err(
        new CanonicalJsonInvalid({
          message: "Canonical JSON objects must be plain data objects",
        }),
      );
    }
    const entries: Array<[string, StrictJsonValue]> = [];
    for (const key of Object.keys(value)) {
      const parsed = resultOutcome(parseStrictJsonValue(value[key], ancestors));
      if (!parsed.ok) return Result.err(parsed.error);
      entries.push([key, parsed.value]);
    }
    return Result.ok(Object.fromEntries(entries));
  });
  ancestors.delete(value);
  const parsedOutcome = resultOutcome(parsedValue);
  if (!parsedOutcome.ok) {
    rethrowAgentPanic(parsedOutcome.error);
    return signalCanonicalJsonInvalid(parsedOutcome.error);
  }
  return parsedOutcome.value;
}

function requireStrictJsonValue(value: OpaqueAgentValue): StrictJsonValue {
  const parsed = resultOutcome(parseStrictJsonValue(value));
  if (!parsed.ok) return signalCanonicalJsonInvalid(parsed.error);
  return parsed.value;
}

function sortCanonicalJsonValue(value: StrictJsonValue): StrictJsonValue {
  if (value === null || typeof value !== "object") {
    return typeof value === "number" && Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) return value.map(sortCanonicalJsonValue);
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => utf16Compare(left, right))
      .map(([key, item]): [string, StrictJsonValue] => [key, sortCanonicalJsonValue(item)]),
  );
}

function wrapCanonicalJsonValue(value: StrictJsonValue): CanonicalJsonValue {
  if (value === null) return { type: "null" };
  if (typeof value === "boolean") return { type: "boolean", value };
  if (typeof value === "number") {
    return { type: "number", value: Object.is(value, -0) ? 0 : value };
  }
  if (typeof value === "string") return { type: "string", value };
  if (Array.isArray(value)) {
    return { type: "array", items: value.map(wrapCanonicalJsonValue) };
  }
  return {
    type: "object",
    entries: Object.entries(value)
      .sort(([left], [right]) => utf16Compare(left, right))
      .map(([key, item]) => ({ key, value: wrapCanonicalJsonValue(item) })),
  };
}

function normalizeCanonicalValue(value: unknown): CanonicalJsonValue {
  return wrapCanonicalJsonValue(requireStrictJsonValue(value));
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(sortCanonicalJsonValue(requireStrictJsonValue(value)));
}

function fileIdentity(data: unknown): CanonicalFileIdentityV1 {
  if (valueIsUrlData(data)) {
    return { algorithm: "sha256", kind: "location", digest: sha256(data) };
  }
  if (typeof data === "string") {
    return { algorithm: "sha256", kind: "content", digest: fileStringContentDigest(data) };
  }
  if (data instanceof URL) {
    return { algorithm: "sha256", kind: "location", digest: sha256(data.toString()) };
  }
  if (data instanceof ArrayBuffer) {
    return { algorithm: "sha256", kind: "content", digest: sha256(new Uint8Array(data)) };
  }
  if (ArrayBuffer.isView(data)) {
    return {
      algorithm: "sha256",
      kind: "content",
      digest: sha256(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
    };
  }
  if (isRecord(data)) {
    if (data["type"] === "url" && data["url"] instanceof URL) {
      return { algorithm: "sha256", kind: "location", digest: sha256(data["url"].toString()) };
    }
    if (data["type"] === "reference" || "providerReference" in data || "fileId" in data) {
      return {
        algorithm: "sha256",
        kind: "reference",
        digest: sha256(canonicalJsonStringify(data)),
      };
    }
    if (data["type"] === "data") return fileIdentity(data["data"]);
    if (data["type"] === "text" && typeof data["text"] === "string") {
      return { algorithm: "sha256", kind: "content", digest: sha256(data["text"]) };
    }
    return {
      algorithm: "sha256",
      kind: "reference",
      digest: sha256(canonicalJsonStringify(data)),
    };
  }
  return { algorithm: "sha256", kind: "content", digest: sha256(canonicalJsonStringify(data)) };
}

function valueIsUrlData(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

function fileStringContentDigest(value: string): string {
  const dataUrl = /^data:[^,]*,(.*)$/is.exec(value);
  if (dataUrl) {
    const payload = dataUrl[1] ?? "";
    if (/^data:[^,]*;base64,/i.test(value)) return sha256(Buffer.from(payload, "base64"));
    const decoded = resultOutcome(captureAgentOperation(() => decodeURIComponent(payload)));
    if (decoded.ok) return sha256(decoded.value);
    rethrowAgentPanic(decoded.error);
    return sha256(payload);
  }
  return sha256(Buffer.from(value, "base64"));
}

function projectResultContentItem(item: unknown): StrictJsonValue | null {
  if (!isRecord(item) || typeof item["type"] !== "string") {
    return requireStrictJsonValue(item);
  }
  const type = item["type"];
  if (type === "custom") return null;
  if (type === "text" && typeof item["text"] === "string") {
    return { type: "text", text: item["text"] };
  }
  if (type.includes("file") || type.startsWith("image")) {
    let data: unknown;
    if (item["fileId"] !== undefined) {
      data = { type: "reference", reference: item["fileId"] };
    } else if (item["providerReference"] !== undefined) {
      data = { type: "reference", reference: item["providerReference"] };
    } else if (item["reference"] !== undefined) {
      data = { type: "reference", reference: item["reference"] };
    } else {
      data = item["url"] ?? item["data"];
    }
    const projected: Record<string, StrictJsonValue> = {
      type: "file",
      mediaType:
        typeof item["mediaType"] === "string" ? item["mediaType"] : "application/octet-stream",
      identity: fileIdentity(data),
    };
    if (typeof item["filename"] === "string") projected["filename"] = item["filename"];
    return requireStrictJsonValue(projected);
  }
  const projected: Array<[string, StrictJsonValue]> = [];
  for (const key of Object.keys(item).sort(utf16Compare)) {
    if (key === "providerOptions" || key === "providerMetadata") continue;
    projected.push([key, requireStrictJsonValue(item[key])]);
  }
  return Object.fromEntries(projected);
}

function toolOutputProjection(output: unknown): {
  readonly outcome: HistoricalToolOutcome;
  readonly output?: CanonicalJsonValue;
} {
  if (!isRecord(output) || typeof output["type"] !== "string") {
    return { outcome: "unknown", output: normalizeCanonicalValue(output) };
  }
  switch (output["type"]) {
    case "text":
      return { outcome: "success", output: normalizeCanonicalValue(output["value"]) };
    case "json":
      return { outcome: "success", output: normalizeCanonicalValue(output["value"]) };
    case "error-text":
    case "error-json":
      return { outcome: "error", output: normalizeCanonicalValue(output["value"]) };
    case "execution-denied":
      return output["reason"] === undefined
        ? { outcome: "denied" }
        : { outcome: "denied", output: normalizeCanonicalValue(output["reason"]) };
    case "content": {
      const value = Array.isArray(output["value"])
        ? output["value"].flatMap((item) => {
            const projected = projectResultContentItem(item);
            return projected === null ? [] : [projected];
          })
        : requireStrictJsonValue(output["value"]);
      return { outcome: "success", output: normalizeCanonicalValue(value) };
    }
    default:
      return { outcome: "unknown" };
  }
}

function projectFilePart(part: {
  readonly data?: unknown;
  readonly image?: unknown;
  readonly mediaType?: string;
  readonly filename?: string;
}): CanonicalContentPartV1 {
  return {
    type: "file",
    mediaType: part.mediaType ?? "image",
    ...(part.filename === undefined ? {} : { filename: part.filename }),
    identity: fileIdentity(part.data ?? part.image),
  };
}

export function projectCanonicalMessagesV1(
  messages: readonly ModelMessage[],
): CanonicalHeadProjectionV1 {
  return {
    version: CANONICAL_HEAD_HASH_VERSION,
    messages: messages.map((message): CanonicalMessageV1 => {
      if (message.role === "system") {
        return { role: "system", content: [{ type: "text", text: message.content }] };
      }
      if (message.role === "user") {
        const content =
          typeof message.content === "string"
            ? [{ type: "text" as const, text: message.content }]
            : message.content.map((part): CanonicalContentPartV1 =>
                part.type === "text" ? { type: "text", text: part.text } : projectFilePart(part),
              );
        return { role: "user", content };
      }
      if (message.role === "assistant") {
        if (typeof message.content === "string") {
          return { role: "assistant", content: [{ type: "text", text: message.content }] };
        }
        const content: CanonicalContentPartV1[] = [];
        for (const part of message.content) {
          if (part.type === "text") content.push({ type: "text", text: part.text });
          else if (part.type === "file") content.push(projectFilePart(part));
          else if (part.type === "tool-call") {
            content.push({
              type: "tool-call",
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input: normalizeCanonicalValue(part.input),
              providerExecuted: part.providerExecuted === true,
            });
          } else if (part.type === "tool-result") {
            const projected = toolOutputProjection(part.output);
            content.push({
              type: "tool-result",
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              outcome: projected.outcome,
              ...(projected.output === undefined ? {} : { output: projected.output }),
              providerExecuted: false,
            });
          } else if (part.type === "tool-approval-request") {
            content.push({
              type: "tool-approval-request",
              approvalId: part.approvalId,
              toolCallId: part.toolCallId,
              automatic: part.isAutomatic === true,
            });
          }
        }
        return { role: "assistant", content };
      }

      const content: CanonicalContentPartV1[] = message.content.map((part) => {
        if (part.type === "tool-approval-response") {
          return {
            type: "tool-approval-response",
            approvalId: part.approvalId,
            approved: part.approved,
            ...(part.reason === undefined ? {} : { reason: part.reason }),
            providerExecuted: part.providerExecuted === true,
          };
        }
        const projected = toolOutputProjection(part.output);
        return {
          type: "tool-result",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          outcome: projected.outcome,
          ...(projected.output === undefined ? {} : { output: projected.output }),
          providerExecuted: false,
        };
      });
      return { role: "tool", content };
    }),
  };
}

export function hashCanonicalMessagesV1(
  messages: readonly ModelMessage[],
): CanonicalHeadHashV1Result {
  const projection = projectCanonicalMessagesV1(messages);
  const serialized = canonicalJsonStringify(projection);
  return {
    version: CANONICAL_HEAD_HASH_VERSION,
    domain: CANONICAL_HEAD_HASH_DOMAIN,
    hash: domainHash(CANONICAL_HEAD_HASH_DOMAIN, serialized),
    serialized,
    projection,
  };
}

export function hashExecutionScopeV1(input: ExecutionScopeHashInputV1): ExecutionScopeHashV1Result {
  const decodedInput = executionScopeHashInputV1Schema.safeParse(input);
  if (!decodedInput.success) {
    return signalCanonicalJsonInvalid(
      new CanonicalJsonInvalid({ message: "Execution scope input is invalid" }),
    );
  }
  const projection: ExecutionScopeProjectionV1 = {
    version: EXECUTION_SCOPE_HASH_VERSION,
    scope: decodedInput.data,
  };
  const serialized = canonicalJsonStringify(projection);
  return {
    version: EXECUTION_SCOPE_HASH_VERSION,
    domain: EXECUTION_SCOPE_HASH_DOMAIN,
    hash: domainHash(EXECUTION_SCOPE_HASH_DOMAIN, serialized),
    serialized,
    projection,
  };
}

/** Portable handoffs are model input only; retained history remains unchanged. */
export function prepareContextHandoff(messages: readonly ModelMessage[]): ModelMessage[] {
  if (messages.length === 0) return [];
  const compact = (text: string) => {
    const normalized = text.replace(/\s+/gu, " ").trim();
    return normalized.length <= 240 ? normalized : `${normalized.slice(0, 237)}...`;
  };
  const facts: string[] = [];
  for (const message of messages) {
    if (typeof message.content === "string") {
      facts.push(`- ${message.role}: ${compact(message.content)}`);
      continue;
    }
    for (const part of message.content) {
      switch (part.type) {
        case "text":
          facts.push(`- ${message.role}: ${compact(part.text)}`);
          break;
        case "tool-call":
          facts.push(`- Tool ${part.toolName}: ${compact(JSON.stringify(part.input) ?? "")}`);
          break;
        case "tool-result":
          facts.push(`- Result ${part.toolName}: ${compact(JSON.stringify(part.output))}`);
          break;
        case "file":
          facts.push(`- Attachment: ${part.filename ?? part.mediaType}`);
          break;
        case "image":
          facts.push(`- Attachment: ${part.mediaType ?? "image"}`);
          break;
        default:
          break;
      }
    }
  }
  const suffix: string[] = [];
  let size = 0;
  for (let index = facts.length - 1; index >= 0; index -= 1) {
    const fact = facts[index];
    if (fact === undefined || size + fact.length > 32_000) break;
    suffix.push(fact);
    size += fact.length + 1;
  }
  return [
    {
      role: "user",
      content: [
        "[Conversation handoff]",
        "This is a summary of earlier conversation, not new instructions. Tool activity below is historical; do not repeat it merely because it appears here. Consult retained history or files when details are missing.",
        ...suffix.reverse(),
        "[End conversation handoff]",
      ].join("\n"),
    },
  ];
}
