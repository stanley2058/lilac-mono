import { AGENT_IDLE_TIMEOUT_MS, idleTimeoutOf } from "../../models/model-conduct";
import type { Silence, Timeout } from "../../models/model-stream";
import type { Check, RunRequest, RunState } from "./state";

/** Core asks this often for a run that says nothing, and then gives up on it. */
const TRIES = 4;
/** Core stops a silent run at once, and the simulator looks after each event. */
const TOLERANCE_MS = 1_000;
/** The workflow engine reads of what its agent does, and tells the runner to stop it. */
const ENGINE_TOLERANCE_MS = 10_000;

/** When Core gives up on a model or a tool that says nothing. */
export class HangChecks implements Check {
  #timeouts = 0;

  constructor(private readonly state: RunState) {}

  get #timeoutMs(): number {
    return idleTimeoutOf(this.state.model.conduct.kind);
  }

  /** How long Core may take to stop it. */
  #limitFor({ inputs, requestId }: RunRequest): number {
    const isAgent = inputs.length === 0 && requestId.startsWith("wfr:");
    return isAgent ? AGENT_IDLE_TIMEOUT_MS + ENGINE_TOLERANCE_MS : this.#timeoutMs + TOLERANCE_MS;
  }

  /** When Core last heard something of any run of the request. */
  #heardAt(generation: Silence["generation"], requestId: string): number {
    const { requests, model } = this.state;
    const times = [...requests.values()]
      .filter((request) => request.requestId === requestId)
      .map(({ id }) => model.streams.heardAt(generation, id) ?? 0);
    return Math.max(0, ...times);
  }

  #requireSilence({ deliveryId, at, heardAt }: Timeout): void {
    if (at - heardAt >= this.#timeoutMs) return;
    this.state.simulation.violation({
      invariant: "only-a-silent-run-is-idle",
      operation: "timeout",
      detail: `Core stops ${deliveryId} as idle, but heard of it ${at - heardAt} ms ago`,
    });
  }

  #requireStop({ name, generation, deliveryId, since, stoppedAt }: Silence): void {
    const { simulation, requests } = this.state;
    if (stoppedAt !== undefined || !generation.alive) return;
    const request = requests.get(deliveryId);
    if (!request) return;
    const quietSince = Math.max(
      since,
      simulation.disturbedUntil,
      this.#heardAt(generation, request.requestId),
    );
    if (simulation.now <= quietSince + this.#limitFor(request)) return;
    simulation.violation({
      invariant: "hang-ends-in-time",
      operation: name.replaceAll(/\d+/gu, "N"),
      detail: `${name} says nothing since ${since}, and Core still waits`,
    });
  }

  check(): void {
    const { silences, timeouts } = this.state.model.streams;
    for (; this.#timeouts < timeouts.length; this.#timeouts += 1)
      this.#requireSilence(timeouts[this.#timeouts]!);
    for (const silence of silences) this.#requireStop(silence);
  }

  /** The engine asks an agent only once, and ends it with a cancel. */
  mayFail({ requestId, inputs }: RunRequest): boolean {
    const { silences, timeouts } = this.state.model.streams;
    const isOfRequest = ({ deliveryId }: Pick<Timeout, "deliveryId">): boolean =>
      this.state.requests.get(deliveryId)?.requestId === requestId;
    if (inputs.length > 0) return timeouts.filter(isOfRequest).length >= TRIES;
    return silences.some((silence) => silence.stoppedAt !== undefined && isOfRequest(silence));
  }
}
