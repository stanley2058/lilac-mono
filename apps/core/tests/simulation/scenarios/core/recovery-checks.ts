import type { ClockReading } from "../../engine/simulation";
import type { ModelCall } from "../../models/language-model";
import type { Check, CoreState, Request, RunRequest } from "./state";

const DAY_MS = 24 * 60 * 60_000;
type Delivery = RunRequest & Pick<Request, "accepted" | "terminalAt">;
type State<T> = Pick<CoreState, "simulation" | "model" | "named"> & {
  readonly requests: ReadonlyMap<string, T>;
};

/** Only a wait opened before the deadline can bridge a day without progress.
 * A late model or tool result alone cannot revive a request. */
export function expiredSince(
  input: number,
  confirmed: readonly number[],
  now: number,
  waits: readonly { createdAt: number; updatedAt: number }[] = [],
): boolean {
  let progress = input;
  for (const step of [...confirmed, now]) {
    for (const wait of waits) {
      if (wait.updatedAt <= progress || wait.updatedAt > step) continue;
      if (wait.createdAt - progress < DAY_MS) progress = wait.updatedAt;
    }
    if (step - progress >= DAY_MS) return true;
    progress = step;
  }
  return false;
}

/** Use Core's clock for both dispatch and terminalization, just as for confirmed progress. */
export function expiredInput(state: CoreState, request: Request): boolean {
  if (request.queue !== "prompt" || request.inputs.length === 0) return false;
  if (state.cancelled.has(request.requestId)) return false;
  const now = request.terminalAt ?? state.simulation.wallOf("core");
  const cutoff = now - DAY_MS;
  if (request.writingOn !== undefined && request.writingOn <= cutoff) return false;
  let latest = -Infinity;
  for (const name of request.inputs) {
    const sent = [...state.messages.values()].find((message) => message.name === name)?.sentAt;
    if (sent === undefined || sent > cutoff) return false;
    latest = Math.max(latest, sent);
  }
  // Discord cards offer answers only. Runner cleanup can cancel a card without user input.
  const waits = state
    .questionRows?.()
    .filter(
      (row) =>
        row.deliveryId === request.id &&
        state.named(row.requestId) === request.requestId &&
        row.mode === "deferred" &&
        row.messageId !== null &&
        row.state === "answered",
    );
  if (!expiredSince(latest, state.model.confirmed.get(request.id) ?? [], now, waits)) return false;
  return !state
    .outputsOf(request.requestId)
    .some(({ id, at }) => id === request.id && at <= cutoff);
}

/** A summary or a user quoting a notice is not a new notice. */
function noticesIn({ texts, historyTexts }: ModelCall, restored = 0) {
  return texts.flatMap((text, index) => {
    if (index < Math.max(historyTexts, restored) || !text.startsWith("Core downtime")) return [];
    const marker = texts[index - 1];
    if (!marker?.startsWith('<LILAC_GENERATED:v1>\n{"kind":"restart_notice"')) return [];
    // Restarts may interrupt the same request repeatedly. An expiry happens only once.
    const expired = /Request (\S+) expired and was interrupted/iu.exec(text)?.[1];
    const keys = expired ? [marker, `expired:${expired}`] : [marker];
    return [{ marker, text, keys }];
  });
}

/** What an agent must know at its first chance to act, even when its answer succeeds. */
export class RecoveryChecks<T extends Delivery> implements Check {
  #checked = 0;
  readonly #last = new Map<string, { call: ModelCall; clock: ClockReading; restored: number }>();
  readonly #ended = new Map<string, Delivery[]>();
  readonly #readers = new Map<string, ModelCall>();
  readonly #unread = new Map<string, { marker: string; fact: string; persists: boolean }[]>();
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
    const unread = this.#unread.get(request.channel) ?? [];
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
    const unread = this.#unread.get(request.channel) ?? [];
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
    const persists = operation === "ended turn" || gap !== undefined;
    this.#unread.set(request.channel, [...unread, ...facts.map((item) => ({ ...item, persists }))]);
    call.generation.note(`learns of ${operation} for ${request.inputs.join(" ")}`);
  }

  #checkFact(notice: string, request: Delivery, operation: string): void {
    if (!/last confirmed progress/iu.test(notice) || !/verify/iu.test(notice))
      this.#fail(request, operation, "lacks a new notice with progress and verification advice");
    const stamp = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/u.exec(notice)?.[0];
    if (!stamp) this.#fail(request, operation, "omits when progress stopped");
    if (
      operation === "ended turn" &&
      Date.parse(stamp) > (request.terminalAt ?? this.state.simulation.wallOf("core")) - DAY_MS
    )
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

  #followReader(request: Delivery, call: ModelCall, restored: number): void {
    const { channel } = request;
    const prior = this.#readers.get(channel);
    this.#readers.set(channel, call);
    if (prior?.finishedStep) {
      for (const key of noticesIn(prior).flatMap(({ keys }) => keys)) this.#acknowledged.add(key);
      this.#unread.delete(channel);
    }
    const notices = noticesIn(call, restored);
    const seen = new Set<string>();
    for (const key of notices.flatMap(({ keys }) => keys)) {
      if (this.#acknowledged.has(key) || seen.has(key))
        this.#fail(request, "repeated notice", "presents a previous interruption as new");
      seen.add(key);
    }
    const changed = prior?.generation !== call.generation || prior.deliveryId !== call.deliveryId;
    const pending = this.#unread.get(channel) ?? [];
    // A restart describes the interruption of this attempt afresh. Persisted conversation
    // facts still belong to the next reader, even if it is a different delivery.
    const required = changed ? pending.filter(({ persists }) => persists) : pending;
    for (const item of required) {
      // Maintenance can retry a delivery with a new agent in the same process.
      // Its restart identifier is per attempt, while stored facts keep theirs.
      const renewed = !item.persists && prior?.setup !== call.setup;
      const present = notices.find(
        ({ marker, text }) =>
          (marker === item.marker || renewed) &&
          this.state.named(text).split("\n").includes(item.fact),
      );
      if (!present) this.#fail(request, "retry", "lost a notice before the model could answer");
      item.marker = present.marker;
    }
    this.#unread.set(channel, required);
  }

  // A restart can restore the full input of a completed step without the assistant
  // reply that marked it as history. An unfinished step still owes its notices.
  #restoredPrefix(call: ModelCall): number {
    const last = this.#last.get(call.deliveryId);
    if (!last) return 0;
    let boundary = last.restored;
    if (last.call.generation !== call.generation || last.call.setup !== call.setup)
      boundary = last.call.finishedStep
        ? last.call.texts.length
        : Math.max(last.call.historyTexts, last.restored);
    let shared = 0;
    while (shared < boundary && call.texts[shared] === last.call.texts[shared]) shared++;
    return shared;
  }

  #checkPrompt(request: Delivery, call: ModelCall, clock: ClockReading, restored: number): void {
    const last = this.#last.get(request.id);
    const previous = last?.call;
    this.#followReader(request, call, restored);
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
      const restored = this.#restoredPrefix(call);
      this.#checkPrompt(request, call, clock, restored);
      this.#last.set(request.id, { call, clock, restored });
    }
  }
}
