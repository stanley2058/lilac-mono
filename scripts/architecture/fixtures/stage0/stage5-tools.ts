import type { Result } from "better-result";

import type {
  ImportedNestedContract,
  ImportedOverBudgetContract,
  ImportedRecursiveContract,
} from "./stage5-contracts.ts";

export interface ToolObservation {
  readonly name: string;
  readonly input: unknown;
  readonly output?: unknown;
}

export interface DecodedToolObservation {
  readonly name: "bash" | "read_file";
  readonly summary: string;
}

export interface DecodeFailure {
  readonly _tag: "DecodeFailure";
  readonly message: string;
}

declare const decodedResult: Result<DecodedToolObservation, DecodeFailure>;
declare const unknownSuccessResult: Result<unknown, DecodeFailure>;
declare const unknownErrorResult: Result<DecodedToolObservation, unknown>;

interface NestedUnknownFailure {
  readonly _tag: "NestedUnknownFailure";
  readonly details: { readonly cause: unknown };
}

interface NestedAnyFailure {
  readonly _tag: "NestedAnyFailure";
  readonly details: { readonly cause: ReturnType<typeof JSON.parse> };
}

interface NestedNeverFailure {
  readonly _tag: "NestedNeverFailure";
  readonly details: { readonly cause: never };
}

declare const nestedUnknownErrorResult: Result<DecodedToolObservation, NestedUnknownFailure>;
declare const nestedAnyErrorResult: Result<DecodedToolObservation, NestedAnyFailure>;
declare const nestedNeverErrorResult: Result<DecodedToolObservation, NestedNeverFailure>;

export function decodeKnownToolObservation(
  raw: ToolObservation,
): Result<DecodedToolObservation, DecodeFailure> {
  void raw;
  return decodedResult;
}

export function genericToolDecoder<T>(raw: ToolObservation): Result<T, DecodeFailure> {
  void raw;
  return decodedResult as Result<T, DecodeFailure>;
}

export function nonResultToolDecoder(raw: ToolObservation): DecodedToolObservation {
  void raw;
  return { name: "bash", summary: "Bash" };
}

export function unknownSuccessToolDecoder(raw: ToolObservation): Result<unknown, DecodeFailure> {
  void raw;
  return unknownSuccessResult;
}

export function unknownErrorToolDecoder(
  raw: ToolObservation,
): Result<DecodedToolObservation, unknown> {
  void raw;
  return unknownErrorResult;
}

export function nestedUnknownErrorToolDecoder(
  raw: ToolObservation,
): Result<DecodedToolObservation, NestedUnknownFailure> {
  void raw;
  return nestedUnknownErrorResult;
}

export function nestedAnyErrorToolDecoder(
  raw: ToolObservation,
): Result<DecodedToolObservation, NestedAnyFailure> {
  void raw;
  return nestedAnyErrorResult;
}

export function nestedNeverErrorToolDecoder(
  raw: ToolObservation,
): Result<DecodedToolObservation, NestedNeverFailure> {
  void raw;
  return nestedNeverErrorResult;
}

export function typedInputToolDecoder(
  raw: DecodedToolObservation,
): Result<DecodedToolObservation, DecodeFailure> {
  void raw;
  return decodedResult;
}

declare const nestedContractResult: Result<ImportedNestedContract, DecodeFailure>;
declare const overBudgetResult: Result<ImportedOverBudgetContract, DecodeFailure>;
declare const recursiveResult: Result<ImportedRecursiveContract, DecodeFailure>;

export function nestedMethodToolDecoder(
  raw: ToolObservation,
): Result<ImportedNestedContract, DecodeFailure> {
  void raw;
  return nestedContractResult;
}

export function overBudgetToolDecoder(
  raw: ToolObservation,
): Result<ImportedOverBudgetContract, DecodeFailure> {
  void raw;
  return overBudgetResult;
}

export function recursiveToolDecoder(
  raw: ToolObservation,
): Result<ImportedRecursiveContract, DecodeFailure> {
  void raw;
  return recursiveResult;
}

export type ToolProjection =
  | { readonly kind: "bash"; readonly command: string }
  | { readonly kind: "read"; readonly path: string }
  | { readonly kind: "malformed-known-tool"; readonly preview: string }
  | { readonly kind: "unknown-tool"; readonly preview: string };
