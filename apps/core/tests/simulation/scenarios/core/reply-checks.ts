import { USER } from "../../models/chat";
import { isRoutedWithOthers, isTakenUnheard } from "./known-faults";
import type { Check, CoreState, Request } from "./state";

/** The channel and the user that every workflow waits for. */
const ASKED_IN = "channel-1";

type Wait = {
  readonly run: string;
  readonly state: string;
  /** As `discord:<channel>:<message>`. */
  readonly answer: string | null;
  readonly createdAt: number;
  readonly deadline: number;
  readonly runState: string;
  readonly result: string | null;
};

/**
 * A workflow that waits for a reply takes one message of its user, and the router every other one. No message belongs
 * to both. The message ends the wait of every run that waits in its channel, and is counted for one of them. A run says
 * that it was answered only when a message has ended its wait.
 */
export function replyChecks(
  state: CoreState,
  /** Whether somebody has paused the run. It hears of no reply while it stands still. */
  wasPaused: (run: string) => boolean = () => false,
): Check {
  const { simulation, chat, consumed, requests, parameters } = state;
  /** By run, the message that is counted for it. */
  const taken = new Map<string, string>();
  const seen = new Set<string>();

  const complain = (invariant: string, operation: string, detail: string): never =>
    simulation.violation({ invariant, operation, detail });

  const waits = (): readonly Wait[] =>
    state.workflows.read<Wait>(
      `SELECT wait.run_id AS run, wait.state, wait.resolved_by AS answer, wait.created_at AS createdAt,
           wait.deadline_at AS deadline, run.state AS runState, run.result_json AS result
         FROM workflow_waits AS wait JOIN workflow_runs AS run ON run.run_id = wait.run_id
         WHERE wait.match_kind = 'reply' ORDER BY wait.created_at, wait.run_id`,
    );

  const requireOneOwner = (name: string): void => {
    const request = [...requests.values()].find(({ inputs }) => inputs.includes(name));
    if (!request || isTakenUnheard(state, state.messageNamed(name)!.writtenAt)) return;
    if (isRoutedWithOthers(state, request, name)) return;
    complain(
      "message-has-one-owner",
      request.queue,
      `${name} has answered a workflow, and is in ${request.requestId}`,
    );
  };

  const take = (name: string, run: string): void => {
    consumed.add(name);
    simulation.note(`the workflow takes ${name}`);
    const { user } = state.messageNamed(name) ?? {};
    if (user !== USER || !name.startsWith(`${ASKED_IN}/`))
      complain("wait-ends-with-its-reply", "stranger", `The workflow takes ${name} of ${user}`);
    const earlier = taken.get(run);
    if (earlier)
      complain(
        "wait-ends-with-its-reply",
        "more than one",
        `One wait has taken ${earlier} and ${name}`,
      );
    taken.set(run, name);
  };

  const requireAnswer = ({ run, state: at, answer, runState, result }: Wait): void => {
    if (runState !== "succeeded") return;
    const [isAnswered] = JSON.parse(result!) as readonly [boolean];
    const [, channel = "", message = ""] = answer?.split(":") ?? [];
    const name = `${chat.named(channel)}/${chat.named(message)}`;
    const isEnded = at === "resolved" && consumed.has(name);
    if (isAnswered === isEnded && (isEnded || !taken.has(run))) return;
    complain(
      "wait-ends-with-its-reply",
      isAnswered ? "nothing taken" : "taken",
      `The run says ${isAnswered ? "that it was answered" : "that nobody answered"}, and its wait is ${at} by ${isEnded ? name : "no message"}`,
    );
  };

  /** Core has decided what becomes of the message. No run goes on waiting for it. */
  const requireNoWait = (name: string, where: string, all: readonly Wait[]): void => {
    // A wait goes by the clock of the host.
    if (parameters.clock === "jumps" || parameters.clock === "days") return;
    const message = state.messageNamed(name);
    if (message?.user !== USER || message.channel !== ASKED_IN) return;
    const writtenAt = message.writtenAt + simulation.wallNow - simulation.now;
    const missed = all.find(
      (wait) =>
        wait.state === "pending" &&
        wait.runState === "running" &&
        !wasPaused(wait.run) &&
        wait.createdAt < writtenAt &&
        wait.deadline > simulation.wallNow,
    );
    if (!missed) return;
    complain(
      "wait-ends-with-its-reply",
      `missed, ${where}`,
      `${name} is ${where}, although a run waits for it for another ${missed.deadline - simulation.wallNow} ms`,
    );
  };

  const requireRoute = ({ id, inputs }: Request, all: readonly Wait[]): void => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const name of inputs) requireNoWait(name, "in a request", all);
  };

  return {
    check() {
      const all = waits();
      if (all.length === 0) return;
      for (const { channel, message, run } of state.consumedReplies()) {
        const name = `${chat.named(channel)}/${chat.named(message)}`;
        if (consumed.has(name)) continue;
        take(name, run);
        requireNoWait(name, "a reply", all);
      }
      for (const name of consumed) requireOneOwner(name);
      for (const wait of all) requireAnswer(wait);
      for (const request of requests.values()) requireRoute(request, all);
    },
  };
}
