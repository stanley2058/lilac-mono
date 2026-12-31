import type { ToolAgent } from "../../models/tools/agent";
import type { ToolClient } from "../../models/runner/tool-client";
import { attachedName, noteOf } from "../../models/tools/plan";
import type { PromptedCall } from "../../models/tools/prompt";
import { owesAnswer } from "./answers";
import { isDroppedWithSkip } from "./known-faults";
import type { Check, CoreState } from "./state";
import { faultOfFile } from "./talk-checks";

export type ToolServerCheck = Check & {
  /** The files that a tool has attached and that the finished reply does not have. */
  unfinished(): readonly string[];
};

/** An error proves nothing, because the server can have done its work when the answer is lost. */
function succeeded({ output = "" }: PromptedCall): boolean {
  return output.includes('\\"ok\\":true');
}

/** What the agent does with the tools of the tool server reaches the chat, and once. */
export function toolServerChecks(
  state: CoreState,
  { prompts, steps }: ToolAgent,
  { requests: requestOf }: Pick<ToolClient, "requests">,
): ToolServerCheck {
  const { simulation, chat, requests } = state;
  const attached = new Set<string>();
  let checked = 0;
  let written = 0;

  const violate = (invariant: string, operation: string, detail: string): void =>
    simulation.violation({ invariant, operation, detail });

  const requireMessage = (id: string): void => {
    const texts = chat.answers.map(({ text }) => text);
    const sent = texts.filter((text) => text === noteOf(id)).length;
    if (sent === 1) return;
    violate("sent-message-is-there", "send", `${id} succeeded, and the chat has it ${sent} times`);
  };

  const requireOneMessage = (): void => {
    const texts = chat.answers.map(({ text }) => text).filter((text) => text.startsWith("note "));
    const repeated = texts.find((text, index) => texts.indexOf(text) !== index);
    if (repeated) violate("message-is-sent-once", "send", `The chat has "${repeated}" twice`);
  };

  const faultsOf = (id: string): readonly string[] => {
    const requestId = chat.named(requestOf.get(id)!);
    const runs = [...requests.values()].filter((request) => request.requestId === requestId);
    const isOwed = runs.some((run) => owesAnswer(state, run) && !run.outcome!.code);
    if (!isOwed || isDroppedWithSkip(state, requestId)) return [];
    const { channel } = runs[0]!;
    return faultOfFile({ state, channel, file: attachedName(id), times: 1 });
  };

  return {
    check() {
      for (const { calls } of prompts.slice(checked))
        for (const prompted of calls) {
          const kind = steps.asked.get(prompted.id)?.kind;
          if (prompted.isInterrupted || !succeeded(prompted)) continue;
          if (kind === "sends-a-message") requireMessage(prompted.id);
          if (kind === "attaches-a-file") attached.add(prompted.id);
        }
      checked = prompts.length;
      const { length } = chat.server.messages;
      if (length === written) return;
      written = length;
      requireOneMessage();
    },
    unfinished: () => [...attached].flatMap((id) => faultsOf(id).map((fault) => `${id} ${fault}`)),
  };
}
