import { Result, TaggedError, type Result as ResultType } from "better-result";

import { sha256 } from "./workflow-definition";
import { compareCodeUnits } from "./workflow-domain";
import { locateWorkflowCallSites, type WorkflowCallSites } from "./workflow-parser";

const HOST_CALLS = new Set(["agent", "parallel", "pipeline", "phase", "waitForReply", "sleep"]);

type SourceEdit = { start: number; end: number; text: string };

const MANIFEST_PREFIX = "/*lilac-workflow-call-sites:";
const MANIFEST_ENTRY_SOURCE = String.raw`\{"kind":"(?:agent|parallel|pipeline|phase|waitForReply|sleep)","callSiteId":"wfcs:[a-f0-9]{32}"\}`;
const MANIFEST_PATTERN = new RegExp(
  String.raw`^\[(?:${MANIFEST_ENTRY_SOURCE}(?:,${MANIFEST_ENTRY_SOURCE})*)?\]$`,
  "u",
);
const MANIFEST_ENTRY_PATTERN =
  /\{"kind":"(?<kind>agent|parallel|pipeline|phase|waitForReply|sleep)","callSiteId":"(?<callSiteId>wfcs:[a-f0-9]{32})"\}/gu;

export type WorkflowCallSiteManifestEntry = {
  readonly kind: "agent" | "parallel" | "pipeline" | "phase" | "waitForReply" | "sleep";
  readonly callSiteId: string;
};

export class WorkflowCallSiteManifestInvalid extends TaggedError(
  "WorkflowCallSiteManifestInvalid",
)<{ readonly message: string }> {}

export class WorkflowSourceCompileFailed extends TaggedError("WorkflowSourceCompileFailed")<{
  readonly message: string;
}> {}

function isHostCallKind(value: string): value is WorkflowCallSiteManifestEntry["kind"] {
  return HOST_CALLS.has(value);
}

export function parseWorkflowCallSiteManifestUnchecked(
  source: string,
): ResultType<readonly WorkflowCallSiteManifestEntry[], WorkflowCallSiteManifestInvalid> {
  const invalid = (message: string): ResultType<never, WorkflowCallSiteManifestInvalid> =>
    Result.err(new WorkflowCallSiteManifestInvalid({ message }));
  if (!source.startsWith(MANIFEST_PREFIX)) return Result.ok([]);
  const end = source.indexOf("*/");
  if (end < 0) return invalid("Compiled workflow call-site manifest is malformed");
  const encoded = source.slice(MANIFEST_PREFIX.length, end);
  const decodedBytes = Buffer.from(encoded, "base64url");
  if (
    decodedBytes.toString("base64url") !== encoded ||
    decodedBytes.byteLength > 16 * 1024 * 1024
  ) {
    return invalid("Compiled workflow call-site manifest is malformed");
  }
  const decoded = decodedBytes.toString("utf8");
  if (!MANIFEST_PATTERN.test(decoded)) {
    return invalid("Compiled workflow call-site manifest is malformed");
  }
  const entries: WorkflowCallSiteManifestEntry[] = [];
  for (const match of decoded.matchAll(MANIFEST_ENTRY_PATTERN)) {
    const kind = match.groups?.["kind"];
    const callSiteId = match.groups?.["callSiteId"];
    if (!kind || !callSiteId || !isHostCallKind(kind)) {
      return invalid("Compiled workflow call-site manifest is malformed");
    }
    entries.push({ kind, callSiteId });
  }
  if (entries.length > 100_000) return invalid("Compiled workflow call-site manifest is malformed");
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.callSiteId)) {
      return invalid(
        `Compiled workflow call-site manifest contains duplicate ID: ${entry.callSiteId}`,
      );
    }
    seen.add(entry.callSiteId);
  }
  return Result.ok(entries);
}

export function compileWorkflowSourceResult(
  source: string,
  sourceSha256: string,
): ResultType<string, WorkflowSourceCompileFailed> {
  const failed = (message: string) => new WorkflowSourceCompileFailed({ message });
  if (sha256(source) !== sourceSha256) {
    return Result.err(failed("Workflow compiler source hash mismatch"));
  }
  return locateWorkflowCallSites(source)
    .mapError(failed)
    .map((callSites) => rewriteWorkflowSource(source, sourceSha256, callSites));
}

function rewriteWorkflowSource(
  source: string,
  sourceSha256: string,
  callSites: WorkflowCallSites,
): string {
  const edits: SourceEdit[] = [
    { ...callSites.import, text: "" },
    { ...callSites.export, text: "globalThis.__lilacWorkflow = " },
    { ...callSites.exportEnd, text: "" },
  ];
  const manifest: WorkflowCallSiteManifestEntry[] = [];
  for (const { kind, start, argumentsStart, hasArguments } of callSites.hostCalls) {
    const callSiteId = `wfcs:${sha256(`${sourceSha256}:${kind}:${start}`).slice(0, 32)}`;
    manifest.push({ kind, callSiteId });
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
  manifest.sort((left, right) => compareCodeUnits(left.callSiteId, right.callSiteId));
  const encodedManifest = Buffer.from(JSON.stringify(manifest), "utf8").toString("base64url");
  return `${MANIFEST_PREFIX}${encodedManifest}*/\n${compiled}`;
}
