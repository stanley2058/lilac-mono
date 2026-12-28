import { Result, type Result as ResultType } from "better-result";
import { z } from "zod";

import { RunnerFailure } from "./failure";
import { PROTOCOL_VERSION, readUint32 } from "./frames";

export type RunnerReply<T> = { readonly value: T; readonly bytes: Uint8Array };

/** The code is null when something killed the supervisor, so nobody saw the command end. */
export type ReportedExit = { readonly code: number | null; readonly signal: string | null };

const helloSchema = z.object({ protocol: z.literal(PROTOCOL_VERSION), home: z.string() });
const startedSchema = z.object({ pid: z.number() });
const exitSchema = z.object({ code: z.number().nullable(), signal: z.string().nullable() });
const replySchema = z.union([
  z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
  z.object({ value: z.unknown() }),
]);

export function malformedReply(): RunnerFailure {
  return new RunnerFailure({
    phase: "reply",
    code: "EPROTO",
    message: "The runner sent a malformed reply",
  });
}

function parseJson(bytes: Uint8Array): unknown {
  return Result.try({
    try: (): unknown => JSON.parse(new TextDecoder().decode(bytes)),
    catch: malformedReply,
  }).unwrapOr(undefined);
}

/** The runner's home directory, or nothing when it speaks another protocol version. */
export function decodeHello(payload: Uint8Array): string | undefined {
  return helloSchema.safeParse(parseJson(payload)).data?.home;
}

export function decodeStarted(payload: Uint8Array): number | undefined {
  return startedSchema.safeParse(parseJson(payload)).data?.pid;
}

export function decodeExit(payload: Uint8Array): ReportedExit {
  return exitSchema.safeParse(parseJson(payload)).data ?? { code: null, signal: null };
}

export function decodeReply(bytes: Uint8Array): ResultType<RunnerReply<unknown>, RunnerFailure> {
  if (bytes.byteLength < 4) return Result.err(malformedReply());
  const jsonEnd = 4 + readUint32(bytes, 0);
  const decoded = replySchema.safeParse(parseJson(bytes.subarray(4, jsonEnd)));
  if (!decoded.success) return Result.err(malformedReply());
  if ("error" in decoded.data)
    return Result.err(new RunnerFailure({ phase: "reply", ...decoded.data.error }));
  return Result.ok({ value: decoded.data.value, bytes: bytes.subarray(jsonEnd) });
}

export function decodeValue<T>(
  reply: RunnerReply<unknown>,
  schema: z.ZodType<T>,
): ResultType<RunnerReply<T>, RunnerFailure> {
  const decoded = schema.safeParse(reply.value);
  if (!decoded.success) return Result.err(malformedReply());
  return Result.ok({ value: decoded.data, bytes: reply.bytes });
}
