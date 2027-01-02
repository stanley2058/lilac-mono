import type { ClockReading } from "../../engine/simulation";
import type { ModelCall } from "../../models/language-model";
import type { Check, CoreState, Request, RunRequest } from "./state";

const DAY_MS = 24 * 60 * 60_000;
type Delivery = RunRequest & Pick<Request, "accepted">;
type State<T> = Pick<CoreState, "simulation" | "model" | "named"> & {
  readonly requests: ReadonlyMap<string, T>;
};

/** The active part of a case is shorter than a day. Only suspending the host can cross this deadline. */
export function expiredInput(state: CoreState, request: Request): boolean {
  if (request.queue !== "prompt" || request.inputs.length === 0) return false;
  if (state.cancelled.has(request.requestId)) return false;
  const cutoff = (request.endedOn ?? state.simulation.wallNow) - DAY_MS;
  if (request.writingOn !== undefined && request.writingOn <= cutoff) return false;
  const old = request.inputs.every((name) =>
    [...state.messages.values()].some(
      (message) => message.name === name && message.sentAt <= cutoff,
    ),
  );
  if (!old) return false;
  return !state
    .outputsOf(request.requestId)
    .some(({ id, at }) => id === request.id && at <= cutoff);
}

/** A summary or a user quoting a notice is not a new notice. */
function noticesIn({ texts }: ModelCall) {
  return texts.flatMap((text, index) => {
    if (!text.startsWith("Core downtime")) return [];
    const marker = texts[index - 1];
    if (!marker?.startsWith('<LILAC_GENERATED:v1>\n{"kind":"restart_notice"')) return [];
    return [{ marker, text }];
  });
}

/** What an agent must know at its first chance to act, even when its answer succeeds. */
export class RecoveryChecks<T extends Delivery> implements Check {
  #checked = 0;
  readonly #last = new Map<string, { call: ModelCall; clock: ClockReading }>();
  readonly #ended = new Map<string, Delivery[]>();
  readonly #unread = new Map<string, { marker: string; fact: string }[]>();
  readonly #acknowledged = new Set<string>();

  constructor(
    private readonly state: State<T>,
    private readonly isExpired?: (request: T) => boolean,
  ) {}

  expired(request: Delivery): void {
    if (request.outcome?.kind !== "failed" || request.outcome.code !== "interactive-expired")
      this.#fail(request, "expired", "did not end as expired after a day without progress");
    const pending = this.#ended.get(request.channel) ?? [];
    this.#ended.set(request.channel, [...pending, request]);
  }

  #fail(request: Delivery, operation: string, detail: string): never {
    return this.state.simulation.violation({
      invariant: "agent-knows-of-disruption",
      operation,
      detail: `The turn for ${request.inputs.join(" ")} ${detail}`,
    });
  }

  #freshFacts(call: ModelCall, request: Delivery) {
    const unread = this.#unread.get(call.deliveryId) ?? [];
    return noticesIn(call)
      .filter(
        ({ marker }) =>
          !this.#acknowledged.has(marker) && !unread.some((item) => item.marker === marker),
      )
      .flatMap(({ marker, text }) =>
        this.state
          .named(text)
          .split("\n")
          .map((fact) => ({ marker, fact })),
      )
      .filter(({ fact }) =>
        fact.toLowerCase().includes(`request ${request.requestId} `.toLowerCase()),
      );
  }

  #requireNotice(
    call: ModelCall,
    request: Delivery,
    operation: string,
    gap?: { net: number; forward: number },
  ): void {
    const unread = this.#unread.get(call.deliveryId) ?? [];
    const matches = this.#freshFacts(call, request);
    const facts =
      gap === undefined
        ? matches.slice(0, 1)
        : matches.filter(({ fact }) => /clock gap/iu.test(fact));
    if (!facts.length) this.#fail(request, operation, "lacks a new notice about the interruption");
    for (const { fact } of facts) this.#checkFact(fact, request, operation);
    // Core can observe separate gaps at the end of a model step and again after running its tool.
    if (gap !== undefined) {
      const seconds = facts.reduce(
        (sum, { fact }) => sum + Number(/(\d+) seconds/u.exec(fact)?.[1]),
        0,
      );
      // The host can correct its clock backwards between two reads, or Core can
      // observe that correction separately. Only the latter preserves the full forward jump.
      if (
        seconds <= 0 ||
        (seconds !== Math.round(gap.net / 1000) && seconds !== Math.round(gap.forward / 1000))
      )
        this.#fail(request, operation, "does not report the observed clock gap");
    }
    this.#unread.set(call.deliveryId, [...unread, ...facts]);
    call.generation.note(`learns of ${operation} for ${request.inputs.join(" ")}`);
  }

  #checkFact(notice: string, request: Delivery, operation: string): void {
    if (!/last confirmed progress/iu.test(notice) || !/verify/iu.test(notice))
      this.#fail(request, operation, "lacks a new notice with progress and verification advice");
    const stamp = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/u.exec(notice)?.[0];
    if (!stamp) this.#fail(request, operation, "omits when progress stopped");
    if (operation === "ended turn" && Date.parse(stamp) > this.state.simulation.wallNow - DAY_MS)
      this.#fail(request, operation, "reports progress during the outage");
    if (operation === "ended turn" && !/expired and was interrupted/iu.test(notice))
      this.#fail(request, operation, "ended without telling the next agent about the interruption");
    if (
      operation === "interrupted effect" &&
      !/tool[^.]*?(?:uncertain|unknown|may have)/iu.test(notice)
    )
      this.#fail(request, operation, "does not warn that a tool could already have acted");
    if (/treat it as failed|already sees/iu.test(notice))
      this.#fail(request, operation, "claims a result without confirmation");
  }

  #checkPrompt(request: Delivery, call: ModelCall, clock: ClockReading): void {
    const last = this.#last.get(request.id);
    const previous = last?.call;
    // A second crash can interrupt the very request that was to tell the model about the first.
    if (previous?.complete)
      for (const { marker } of noticesIn(previous)) this.#acknowledged.add(marker);
    if (previous?.complete || previous?.generation !== call.generation)
      this.#unread.delete(request.id);
    for (const { fact } of this.#unread.get(request.id) ?? []) {
      if (noticesIn(call).some(({ text }) => this.state.named(text).includes(fact))) continue;
      this.#fail(request, "retry", "lost a notice before the model could answer");
    }
    const ended = this.#ended.get(request.channel);
    if (ended) {
      this.#ended.delete(request.channel);
      for (const turn of ended) this.#requireNotice(call, turn, "ended turn");
    }
    if (previous && previous.generation !== call.generation) {
      const effect = this.state.model.tools.some(
        (tool) =>
          tool.deliveryId === request.id &&
          tool.generation === previous.generation &&
          !call.results.includes(tool.toolCallId),
      );
      return this.#requireNotice(call, request, effect ? "interrupted effect" : "resumed turn");
    }
    const before =
      last?.clock ??
      (request.accepted?.generation === call.generation ? request.accepted.clock : undefined);
    if (!before) return;
    const net = clock.offset - before.offset;
    const forward = net + clock.rewound - before.rewound;
    const reportsCorrection =
      forward > 0 && this.#freshFacts(call, request).some(({ fact }) => /clock gap/iu.test(fact));
    if (net > 0 || reportsCorrection)
      return this.#requireNotice(
        call,
        request,
        last ? "suspended turn" : "clock gap before first call",
        { net, forward },
      );
    if (last || ended) return;
    if (noticesIn(call).length === 0) return;
    const earlier = [...this.state.requests.values()].some(
      (other) => other.channel === request.channel && other.id !== request.id,
    );
    if (earlier) return;
    this.#fail(request, "unaffected turn", "reports downtime in a new conversation");
  }

  check(): void {
    const { model, requests, simulation } = this.state;
    if (model.calls.length === this.#checked) return;
    const clock = simulation.clockReading("core");
    for (const call of model.calls.slice(this.#checked)) {
      this.#checked += 1;
      const request = requests.get(call.deliveryId);
      if (request?.queue !== "prompt" || request.inputs.length === 0) continue;
      if (this.isExpired?.(request))
        this.#fail(request, "expired", "asked the model again after a day without progress");
      this.#checkPrompt(request, call, clock);
      this.#last.set(request.id, { call, clock });
    }
  }
}
