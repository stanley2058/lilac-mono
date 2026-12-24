import type { SubagentProfile } from "@stanley2058/lilac-coding-tools/schemas";
import type { ModelReasoningEffort } from "@stanley2058/lilac-utils";

type ChildToolStatus = "running" | "done";

export type ChildToolState = {
  toolCallId: string;
  status: ChildToolStatus;
  ok: boolean | null;
  display: string;
  updatedSeq: number;
};

export function truncateEnd(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input;
  if (maxLen <= 3) return "...".slice(0, maxLen);
  return input.slice(0, maxLen - 3) + "...";
}

export function normalizeToolDisplay(display: string): string {
  return display
    .replace(/\s*\n+\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function childToolIcon(state: ChildToolState): string {
  if (state.status === "running") return ">";
  if (state.ok) return "+";
  return "x";
}

export function renderSubagentDisplay(params: {
  profile: SubagentProfile;
  children: ReadonlyMap<string, ChildToolState>;
  model?: string;
  reasoning?: ModelReasoningEffort;
}): string {
  const children = Array.from(params.children.values());
  const total = children.length;
  const done = children.filter((c) => c.status === "done").length;
  let model: string | null = null;
  if (params.model) {
    model = params.reasoning ? `${params.model} [${params.reasoning}]` : params.model;
  }
  const header = `subagent (${[params.profile, model, `${done}/${total} done`]
    .filter((part): part is string => part !== null)
    .join("; ")})`;

  if (children.length === 0) return header;

  const recent = children
    .filter((c) => c.updatedSeq > 0)
    .sort((a, b) => b.updatedSeq - a.updatedSeq)
    .slice(0, 3)
    .sort((a, b) => a.updatedSeq - b.updatedSeq);

  if (recent.length === 0) return header;

  const lines = recent.map((c, idx) => {
    const branch = idx === recent.length - 1 ? "`-" : "|-";
    const display = normalizeToolDisplay(c.display || "tool");
    return `${branch} ${childToolIcon(c)} ${truncateEnd(display, 120)}`;
  });

  return [header, ...lines].join("\n");
}
