import { Result, TaggedError, type Result as ResultType } from "better-result";

import { sha256 } from "./workflow-definition";
import { compareCodeUnits } from "./workflow-domain";
import { locateWorkflowCallSites, type WorkflowCallSites } from "./workflow-parser";

type SourceEdit = { start: number; end: number; text: string };

export type WorkflowCallSite = {
  readonly kind: "agent" | "parallel" | "pipeline" | "phase" | "waitForReply" | "sleep";
  readonly callSiteId: string;
};

export type CompiledWorkflowSource = {
  readonly source: string;
  readonly callSites: readonly WorkflowCallSite[];
};

export class WorkflowSourceCompileFailed extends TaggedError("WorkflowSourceCompileFailed")<{
  readonly message: string;
}> {}

export function compileWorkflowSourceResult(
  source: string,
  sourceSha256: string,
): ResultType<CompiledWorkflowSource, WorkflowSourceCompileFailed> {
  const failed = (message: string) => new WorkflowSourceCompileFailed({ message });
  if (sha256(source) !== sourceSha256) {
    return Result.err(failed("Workflow compiler source hash mismatch"));
  }
  return locateWorkflowCallSites(source)
    .mapError(failed)
    .map((located) => rewriteWorkflowSource(source, sourceSha256, located));
}

function rewriteWorkflowSource(
  source: string,
  sourceSha256: string,
  located: WorkflowCallSites,
): CompiledWorkflowSource {
  const edits: SourceEdit[] = [
    { ...located.import, text: "" },
    { ...located.export, text: "globalThis.__lilacWorkflow = " },
    { ...located.exportEnd, text: "" },
  ];
  const callSites: WorkflowCallSite[] = [];
  for (const { kind, start, argumentsStart, hasArguments } of located.hostCalls) {
    const callSiteId = `wfcs:${sha256(`${sourceSha256}:${kind}:${start}`).slice(0, 32)}`;
    callSites.push({ kind, callSiteId });
    edits.push({
      start: argumentsStart,
      end: argumentsStart,
      text: `${JSON.stringify(callSiteId)}${hasArguments ? ", " : ""}`,
    });
  }

  let compiled = source;
  for (const edit of edits.sort(
    (left, right) => right.start - left.start || compareCodeUnits(right.text, left.text),
  )) {
    compiled = `${compiled.slice(0, edit.start)}${edit.text}${compiled.slice(edit.end)}`;
  }
  return { source: compiled, callSites };
}
