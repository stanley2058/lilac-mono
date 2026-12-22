import { CString, dlopen, FFIType, suffix, type Pointer } from "bun:ffi";
import path from "node:path";
import { z } from "zod";
import { Result, type Result as ResultType } from "better-result";
import { opaqueErrorMessage } from "@stanley2058/lilac-utils";

import { jsonObjectSchema } from "./workflow-domain";

/** `bun run build:workflow-parser` puts the library here, in a checkout and in the image. */
const LIBRARY_FILE = path.join(
  import.meta.dir,
  `../../native/workflow-parser/dist/liblilac_workflow_parser.${suffix}`,
);

const definitionSchema = z.strictObject({
  hostCallOptions: z.array(
    z.strictObject({
      call: z.enum(["agent", "pipeline", "waitForReply"]),
      names: z.array(z.string()),
      values: jsonObjectSchema,
      hasDynamicShape: z.boolean(),
      hasDynamicValue: z.boolean(),
    }),
  ),
  metadata: jsonObjectSchema.nullable(),
  error: z.string().nullable(),
});

const offsetSchema = z.number().int().nonnegative();
const rangeSchema = z.strictObject({ start: offsetSchema, end: offsetSchema });
const callSitesSchema = z.strictObject({
  import: rangeSchema,
  export: rangeSchema,
  exportEnd: rangeSchema,
  hostCalls: z.array(
    z.strictObject({
      kind: z.enum(["agent", "parallel", "pipeline", "phase", "waitForReply", "sleep"]),
      start: offsetSchema,
      argumentsStart: offsetSchema,
      hasArguments: z.boolean(),
    }),
  ),
});

/** Core checks `hostCallOptions` first, then reads either `error` or `metadata`. */
export type ParsedWorkflowDefinition = z.infer<typeof definitionSchema>;
export type WorkflowHostCallOptions = ParsedWorkflowDefinition["hostCallOptions"][number];
/** Offsets into the source string. */
export type WorkflowCallSites = z.infer<typeof callSitesSchema>;

const definitionAnswerSchema = answerSchema(definitionSchema);
const callSitesAnswerSchema = answerSchema(callSitesSchema);

function answerSchema<T extends z.ZodType>(value: T) {
  return z.union([z.strictObject({ Ok: value }), z.strictObject({ Err: z.string() })]);
}

type WorkflowParserLibrary = ReturnType<typeof openLibrary>;

function openLibrary(file: string) {
  const read = { args: [FFIType.ptr, FFIType.u64], returns: FFIType.ptr } as const;
  return dlopen(file, {
    read_workflow_definition: read,
    locate_workflow_call_sites: read,
    free_workflow_answer: { args: [FFIType.ptr], returns: FFIType.void },
  }).symbols;
}

export function loadWorkflowParser(file: string): ResultType<WorkflowParserLibrary, string> {
  return Result.try({
    try: () => openLibrary(file),
    catch: (error) =>
      `The workflow parser did not load; run 'bun run build:workflow-parser'. ${opaqueErrorMessage(error, "Unknown cause")}`,
  });
}

let library: WorkflowParserLibrary | undefined;

function openedLibrary(): ResultType<WorkflowParserLibrary, string> {
  if (library) return Result.ok(library);
  return loadWorkflowParser(LIBRARY_FILE).tap((loaded) => {
    library = loaded;
  });
}

export function checkWorkflowParser(): ResultType<void, string> {
  return openedLibrary().map(() => undefined);
}

function takeAnswer(parser: WorkflowParserLibrary, answer: Pointer | bigint | null): unknown {
  if (answer === null) return null;
  const json = new CString(answer).toString();
  parser.free_workflow_answer(answer);
  return JSON.parse(json);
}

/** The terminator gives an empty source an address. */
function encodeSource(source: string): Buffer {
  return Buffer.from(`${source}\0`, "utf8");
}

export function parseWorkflowDefinition(
  source: string,
): ResultType<ParsedWorkflowDefinition, string> {
  const opened = openedLibrary();
  if (opened.isErr()) return Result.err(opened.error);
  const parser = opened.value;
  const bytes = encodeSource(source);
  const answer = parser.read_workflow_definition(bytes, bytes.byteLength - 1);
  const parsed = definitionAnswerSchema.parse(takeAnswer(parser, answer));
  return "Ok" in parsed ? Result.ok(parsed.Ok) : Result.err(parsed.Err);
}

export function locateWorkflowCallSites(source: string): ResultType<WorkflowCallSites, string> {
  const opened = openedLibrary();
  if (opened.isErr()) return Result.err(opened.error);
  const parser = opened.value;
  const bytes = encodeSource(source);
  const answer = parser.locate_workflow_call_sites(bytes, bytes.byteLength - 1);
  const parsed = callSitesAnswerSchema.parse(takeAnswer(parser, answer));
  return "Ok" in parsed ? Result.ok(parsed.Ok) : Result.err(parsed.Err);
}
