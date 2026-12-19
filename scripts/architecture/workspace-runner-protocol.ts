import type { FilePartition, ResultBoundaryIndex } from "./analyzer.ts";
import type { ArchitectureDiagnostic } from "./model.ts";

export const ARCHITECTURE_FINDINGS_EXIT_CODE = 42;
export const ARCHITECTURE_WORKSPACE_FIXTURE_ENV = "LILAC_ARCHITECTURE_WORKSPACE_FIXTURE";
export const ARCHITECTURE_WORKSPACE_FIXTURE_VALUE = "stage8-integration";

/** A partition process first reports its boundaries, then waits for those of the whole workspace. */
export type PartitionReport =
  | { readonly kind: "boundaries"; readonly boundaries: ResultBoundaryIndex }
  | { readonly kind: "findings"; readonly findings: readonly ArchitectureDiagnostic[] };

export interface PartitionInstruction {
  readonly boundaries: ResultBoundaryIndex;
}

const PARTITION_OPTION = /^--partition=(\d+)-(\d+)$/u;

export function partitionOption({ start, end }: FilePartition): string {
  return `--partition=${start}-${end}`;
}

export function parsePartitionOption(option: string): FilePartition {
  const match = PARTITION_OPTION.exec(option);
  if (!match) throw new Error(`Invalid architecture partition '${option}'.`);
  return { start: Number(match[1]), end: Number(match[2]) };
}
