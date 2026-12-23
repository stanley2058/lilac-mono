import type { ModelRequest, ScenarioScript } from "../../e2e/harness";
import type { Finding, Lane } from "./audit";
import { SECRET, verify, type Payload } from "./payload";

type Call = { readonly name: string; readonly args: Record<string, unknown> };

/** A call whose result has to hold all of `sent`, in the result itself or behind its link. */
export type Delivery = {
  readonly label: string;
  readonly call: Call;
  readonly sent: Payload;
  /** Whether the result itself tells the model that a part of it is gone. */
  readonly isLossTold?: (seen: string) => boolean;
};

const COMMAND_MS = 300_000;
const LINK = /(?:resource|tool-result):\/\/[\w-]+/u;

function parsed(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    return output;
  }
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  return Object.values(value).flatMap(strings);
}

type Page = { readonly content?: unknown; readonly nextStart?: unknown };

/** What the model has seen of one delivery so far, and the call that shows it more. */
function progress(
  { call }: Delivery,
  index: number,
  results: ReadonlyMap<string, string>,
): { readonly seen: string; readonly next?: Call & { readonly id: string } } {
  const first = results.get(`d${index}`);
  if (first === undefined) return { seen: "", next: { ...call, id: `d${index}` } };
  const link = LINK.exec(first)?.[0];
  if (call.name !== "read" && !link) return { seen: strings(parsed(first)).join("\n") };

  const target = link ? { path: link } : call.args;
  let output = link ? undefined : first;
  let start: unknown = { type: "offset", offset: 0 };
  let seen = "";
  for (let page = 0; ; page++) {
    const id = `d${index}p${page}`;
    output ??= results.get(id);
    if (output === undefined)
      return { seen, next: { name: "read", args: { ...target, start }, id } };
    const { content, nextStart } = parsed(output) as Page;
    // A page that cannot be read shows the model an error instead.
    if (typeof content !== "string") return { seen: `${seen}\n${output}` };
    seen += content;
    if (!nextStart) return { seen: strings(parsed(seen)).join("\n") };
    start = nextStart;
    output = undefined;
  }
}

function resultsOf(request: ModelRequest): Map<string, string> {
  return new Map(
    request.messages.flatMap((message) =>
      message.role === "tool" ? [[message.callId, message.output] as const] : [],
    ),
  );
}

/**
 * Makes every call at once, then reads what the results left out, page by page, as an agent does.
 * `damage` compares what the model has seen with what the tools printed.
 */
export function deliver(deliveries: readonly Delivery[]): {
  readonly script: ScenarioScript;
  readonly damage: () => Finding[];
} {
  let seen: string[] = [];
  return {
    script: (request) => {
      const hidden = deliveries.find(({ call }) => !request.tools.includes(call.name));
      if (hidden) return { toolCalls: [{ name: "find_tools", args: { query: hidden.call.name } }] };
      const results = resultsOf(request);
      const states = deliveries.map((delivery, index) => progress(delivery, index, results));
      seen = states.map((state) => state.seen);
      const toolCalls = states.flatMap(({ next }) => (next ? [next] : []));
      return toolCalls.length ? { toolCalls } : { text: "done" };
    },
    damage: () =>
      deliveries.flatMap(({ label, sent, isLossTold }, index) => {
        const text = seen[index] ?? "";
        const findings: Finding[] = isLossTold?.(text) ? [] : verify(sent, text);
        if (text.includes(SECRET))
          findings.push({ verdict: "LEAK", detail: "the model sees the credential" });
        return findings.map(({ verdict, detail }) => ({ verdict, detail: `${label}: ${detail}` }));
      }),
  };
}

/** Lets an agent run a command, and returns what the command printed. */
export async function agentRuns(lane: Lane, id: string, command: string): Promise<string> {
  let output = "";
  const tag = lane.core.model.script(id, (_request, model) => {
    if (model.step === 0)
      return { toolCalls: [{ name: "bash", args: { command, timeoutMs: COMMAND_MS } }] };
    output = model.result("bash");
    return { text: "done" };
  });
  await lane.ask(await lane.session.createThread(id), `${tag} go`, COMMAND_MS + 30_000);
  return output;
}
