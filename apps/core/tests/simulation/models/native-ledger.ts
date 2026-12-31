import type { NativeOutputFrontier } from "@stanley2058/lilac-event-bus";
import type { NativeRunnerRequest } from "@stanley2058/lilac-surface-native/runner-port";
import type { SqliteTranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";

export type DeliveryState = "owned" | "completed" | "failed" | "cancelled" | "abandoned";

export type TranscriptMessages = Parameters<
  SqliteTranscriptStore["saveRequestTranscript"]
>[0]["messages"];

/** What the agent wrote for one request, for checks that compare it with what was stored. */
export type WrittenAnswer = {
  readonly state: "running" | "completed" | "failed" | "cancelled";
  readonly text: string;
  /** Everything that a reader could see at some moment, for a run that was cut off. */
  readonly versions: readonly string[];
  /** The inputs that joined the run and that the agent read. */
  readonly heard: ReadonlySet<string>;
};

/** Whatever runs the agent tells this to the checks of a scenario. */
export interface AnswerSource {
  /** The request IDs in the order in which the agent took them. */
  readonly started: readonly string[];
  written(requestId: string): WrittenAnswer | undefined;
  /** Whether the run of this message has failed before Core could store anything of its answer. */
  hasFailedUnstored?(deliveryId: string): boolean;
  /** Whether a known fault has canceled this message. */
  isCanceledByFault?(deliveryId: string): boolean;
  /** Decides itself whether a turn that has ended shows what the agent wrote. */
  agreesWith?(
    requestId: string,
    turn: { readonly state: string; readonly answer: string },
  ): boolean;
  /** The names of the requests that have no answer yet. */
  readonly open: readonly string[];
}

/** One accepted request, with what the journal of its run holds. */
export class Delivery {
  state: DeliveryState = "owned";
  readonly texts: string[] = [];
  readonly versions = new Set<string>();
  readonly consumed: Delivery[] = [];
  /** What joined the run and is not yet in a stored part of the answer. */
  readonly unwritten: Delivery[] = [];
  frontier: NativeOutputFrontier | undefined;
  /** How the run ends, from the moment it stops writing. */
  end: "completed" | "failed" | undefined;
  #current = "";

  constructor(
    readonly name: string,
    readonly request: NativeRunnerRequest,
    readonly deliveryId: string,
    /** The input of the user, also when the request steers the run of another one. */
    readonly inputId: string,
    readonly steers: boolean,
    readonly messages: TranscriptMessages,
  ) {}

  get text(): string {
    return this.texts.join("") + this.#current;
  }

  write(delta: string): void {
    this.#current += delta;
    this.versions.add(this.text.replaceAll("\r\n", "\n"));
  }

  discardPart(): void {
    this.#current = "";
  }

  storePart(frontier: NativeOutputFrontier): void {
    this.texts.push(this.#current);
    this.#current = "";
    this.frontier = frontier;
    this.unwritten.length = 0;
  }
}

/** What the request delivery database and the journal of runs keep between two lives of Core. */
export class DeliveryLedger implements AnswerSource {
  readonly deliveries = new Map<string, Delivery>();
  /** Requests that failed before Core stored them. Production has to send them again. */
  readonly refused = new Map<string, string>();

  state(id: string): DeliveryState | "missing" {
    return this.deliveries.get(id)?.state ?? "missing";
  }

  get started(): readonly string[] {
    const runs = [...this.deliveries.values()].filter(({ steers }) => !steers);
    return [...new Set(runs.map(({ request }) => request.requestId))];
  }

  get open(): readonly string[] {
    return [...this.deliveries.values()]
      .filter(({ state }) => state === "owned")
      .map(({ name }) => name);
  }

  written(requestId: string): WrittenAnswer | undefined {
    const delivery = [...this.deliveries.values()].findLast(
      ({ request, steers }) => request.requestId === requestId && !steers,
    );
    if (!delivery || delivery.state === "abandoned") return undefined;
    const { state, text, versions, consumed, unwritten } = delivery;
    const heard = consumed.filter((steer) => !unwritten.includes(steer));
    return {
      state: state === "owned" ? "running" : state,
      text: text.replaceAll("\r\n", "\n"),
      versions: [...versions],
      heard: new Set(heard.map(({ inputId }) => inputId)),
    };
  }
}
