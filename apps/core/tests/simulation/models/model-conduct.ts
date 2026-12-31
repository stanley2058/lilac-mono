import { APICallError } from "ai";
import type { Domain } from "../engine/decisions";
import type { Generation, Simulation } from "../engine/simulation";
import { SPARE_MODEL } from "./core-settings";

/**
 * How the model of a case behaves. "slow" also hangs, "spare" has a second model for when the first one fails, and
 * "small" has a context window that a conversation soon fills.
 */
export const CONDUCTS = [
  "plain",
  "slow",
  "failing",
  "spare",
  "together",
  "varied",
  "small",
] as const;
export type Conduct = (typeof CONDUCTS)[number];

/** How often a model does each of these, in the cases in which it does them at all. */
export const CONDUCT_RATES = {
  pace: [0.1, 0.3, 0.6],
  hang: [0, 0.1, 0.4],
  trouble: [0.1, 0.4, 0.8],
  breaks: [0.7],
  still: [0.5, 0.8],
  together: [0.5, 0.9],
  upset: [0, 0.3],
  speech: [0.3, 0.7],
  many: [0.8],
} as const;

/** Longer than any case, so that a slow provider never ends a run. */
const NEVER_MS = 24 * 60 * 60_000;
/** Longer than each single wait for a model or a tool that still works. */
const IDLE_TIMEOUT_MS = 90_000;
/** The same for an agent of a workflow, where the engine hears of its work with a delay. */
export const AGENT_IDLE_TIMEOUT_MS = 180_000;
const PACES: Domain = [0, 1_000, 20_000, 80_000];
/** The instructions of Core take more than a third of it, and each result of a tool a tenth. */
const SMALL_WINDOW = { context: 8_000, output: 1_000 };
const LARGE_WINDOW = { context: 1_000_000, output: 100_000 };

/** Whether the messages of the case ask for more work than usual. */
export function isBusy(conduct: Conduct): boolean {
  return conduct === "together" || conduct === "small";
}

export function idleTimeoutOf(conduct: Conduct): number {
  return conduct === "slow" ? IDLE_TIMEOUT_MS : NEVER_MS;
}

/** What the workflow of the case says for it, if it says something else than usual. */
export function workflowLimitsOf(conduct: Conduct): { readonly idleTimeoutMs?: number } {
  return conduct === "slow" ? { idleTimeoutMs: AGENT_IDLE_TIMEOUT_MS } : {};
}

export function limitOf(conduct: Conduct): { readonly context: number; readonly output: number } {
  return conduct === "small" ? SMALL_WINDOW : LARGE_WINDOW;
}

/** What the configuration file says for it. */
export function settingsFor(conduct: Conduct) {
  return {
    idleTimeoutMs: idleTimeoutOf(conduct),
    limit: limitOf(conduct),
    ...(conduct === "spare" ? { fallback: [SPARE_MODEL] } : {}),
  };
}

type Failure = {
  /** Whether production may ask again. */
  readonly isTransient: boolean;
  /** The provider refuses the request, the connection breaks, or the provider says in its answer why it stops. */
  readonly arrives: "as a refusal" | "as a break" | "in the answer";
  readonly retryAfterMs?: number;
  /** What a user has to be told when there is no answer in the end. */
  readonly says: string;
  readonly error: () => unknown;
};

function refusal(statusCode: number, message: string, headers?: Record<string, string>): unknown {
  return new APICallError({
    message,
    url: "https://provider.invalid/v1/responses",
    requestBodyValues: {},
    statusCode,
    ...(headers ? { responseHeaders: headers } : {}),
    responseBody: JSON.stringify({ error: { message } }),
  });
}

/** A provider also says so when a prompt is too long for the model. */
export function tooLong(tokens: number, context: number): unknown {
  const message = `This model's maximum context length is ${context} tokens, but the request has ${tokens}`;
  return refusal(400, message);
}

/** The errors of providers, in the shapes in which the AI SDK hands them on. */
const FAILURES = {
  "rate limited": {
    isTransient: true,
    arrives: "as a refusal",
    retryAfterMs: 11_000,
    says: "Rate limit reached",
    error: () => refusal(429, "Rate limit reached for requests", { "retry-after": "11" }),
  },
  overloaded: {
    isTransient: true,
    arrives: "as a refusal",
    says: "Overloaded",
    error: () => refusal(529, "Overloaded"),
  },
  unreachable: {
    isTransient: true,
    arrives: "as a refusal",
    says: "Cannot connect to API",
    error: () =>
      new APICallError({
        message: "Cannot connect to API: fetch failed",
        url: "https://provider.invalid/v1/responses",
        requestBodyValues: {},
        isRetryable: true,
        cause: new TypeError("fetch failed"),
      }),
  },
  unauthorized: {
    isTransient: false,
    arrives: "as a refusal",
    says: "Incorrect API key",
    error: () => refusal(401, "Incorrect API key provided"),
  },
  broken: {
    isTransient: true,
    arrives: "as a break",
    says: "terminated",
    error: () => new TypeError("terminated"),
  },
  "overloaded midway": {
    isTransient: true,
    arrives: "in the answer",
    says: "Overloaded",
    error: () => ({ type: "overloaded_error", message: "Overloaded" }),
  },
  "refused midway": {
    isTransient: false,
    arrives: "in the answer",
    says: "The answer breaks the rules",
    error: () => ({ type: "invalid_request_error", message: "The answer breaks the rules" }),
  },
} as const satisfies Record<string, Failure>;

const TROUBLES: Domain = ["none", ...Object.keys(FAILURES)];

/** What goes wrong with one request to the provider. */
export type Trouble = Failure & {
  readonly name: string;
  /** How many parts of the answer come before it. */
  readonly after: number;
};

/** Where a model or a tool stops to say anything. A deaf one goes on when Core tells it to stop. */
export type Hang = "no" | "at once" | "midway" | "deaf";

/** Decides what a model does besides what the messages of users ask for. */
export class ModelConduct {
  constructor(
    private readonly simulation: Simulation,
    readonly kind: Conduct,
  ) {}

  /** Where the context window is small, only the summaries fail, so that enough conversations get there. */
  #hasTrouble(name: string): boolean {
    if (this.kind === "small") return name.startsWith("summary");
    return this.kind === "failing" || this.kind === "spare";
  }

  /** An outage of a provider often lasts for longer than one request. */
  troubleOf(generation: Generation, name: string, last: Trouble | undefined): Trouble | undefined {
    if (!this.#hasTrouble(name)) return undefined;
    const id = `${generation.id}>${name}`;
    const isLasting =
      last?.isTransient && this.simulation.choose(`still:${id}`, ["no", "yes"]) === "yes";
    const chosen = isLasting
      ? last.name
      : String(this.simulation.choose(`trouble:${id}`, TROUBLES));
    if (chosen === "none") return undefined;
    const failure: Failure = FAILURES[chosen as keyof typeof FAILURES];
    const after =
      failure.arrives === "as a refusal"
        ? 0
        : Number(this.simulation.choose(`breaks:${id}`, [0, 1, 2, 3]));
    return { ...failure, name: chosen, after };
  }

  /** How long the provider waits before the next part of an answer. */
  paceOf(generation: Generation, name: string, part: number): number {
    if (this.kind !== "slow" || part === 0) return 0;
    return Number(this.simulation.choose(`pace:${generation.id}>${name}/${part}`, PACES));
  }

  hangOf(generation: Generation, name: string, ways: readonly [Hang, ...Hang[]]): Hang {
    if (this.kind !== "slow") return "no";
    return this.simulation.choose(`hang:${generation.id}>${name}`, ways) as Hang;
  }

  /** Whether a tool says that it could not do its work. */
  isUpset(generation: Generation, toolCallId: string): boolean {
    if (this.kind !== "together") return false;
    return this.simulation.choose(`upset:${generation.id}>${toolCallId}`, ["no", "yes"]) === "yes";
  }

  /** How many tools the model calls at once, if it has as many steps before it. */
  togetherOf(generation: Generation, name: string): number {
    if (!isBusy(this.kind)) return 1;
    return Number(this.simulation.choose(`together:${generation.id}>${name}`, [1, 2, 3, 5]));
  }

  speechOf<T extends string>(generation: Generation, name: string, ways: readonly [T, ...T[]]): T {
    if (this.kind !== "varied") return ways[0];
    return this.simulation.choose(`speech:${generation.id}>${name}`, ways) as T;
  }
}
