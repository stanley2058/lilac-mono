const IDLE_TIMEOUT_MS = 60 * 60_000;

/** How a step of a plan ended, for the part of a plan that says what it returns then. */
export type Steps = {
  /** The answer. Throws a `StepFailed` for an agent without one. */
  readonly agent: (prompt: string) => string;
  /** Throws a `StepFailed` when nobody replied in time. */
  readonly reply: () => void;
};

export class StepFailed extends Error {}

export type Plan = {
  readonly uses: string;
  /** The code. Its prompts end with the mark of the version, so that the agents show which version runs. */
  readonly body: (mark: string) => string;
  /** The same work written once more, for the checks. */
  readonly outcome: (steps: Steps, mark: string) => unknown;
  /** Whether it goes on after any error, also of the engine. */
  readonly catches?: boolean;
  readonly maxConcurrent?: number;
  readonly maxTotal?: number;
};

export const DEFAULT_AGENTS = { maxConcurrent: 2, maxTotal: 4 };
/** Longer than what the store keeps in a row, so it becomes a blob. */
export const LARGE_ANSWER = "x".repeat(70_000);
/** What the plan `options` asks for, as the runner must see it. */
export const AGENT_OPTIONS = {
  profile: "explore",
  model: "openai/simulated",
  reasoning: "high",
  options: { speed: "fast" },
  cwd: "packages",
  label: "Größe",
} as const;

const explore = (prompt: string): string => `agent(${prompt}, { profile: "explore" })`;

/** Ends before anybody can look at it. Only for a case that asks for it. */
const QUICK: Plan = {
  uses: "",
  body: (mark) => `return "quick${mark}";`,
  outcome: (_, mark) => `quick${mark}`,
};

const PLANS: Readonly<Record<string, Plan>> = {
  agent: {
    uses: "agent",
    body: (mark) => `return await ${explore(`"one${mark}"`)};`,
    outcome: ({ agent }, mark) => agent(`one${mark}`),
  },
  pair: {
    uses: "agent, parallel",
    body: (mark) => `return await parallel([
      ${explore(`"one${mark}"`)},
      ${explore(`"two${mark}"`)},
    ]);`,
    outcome: ({ agent }, mark) => [agent(`one${mark}`), agent(`two${mark}`)],
  },
  nap: {
    uses: "agent, sleep",
    body: (mark) => `const first = await ${explore(`"one${mark}"`)};
    await sleep(12000);
    return [first, await ${explore(`"two${mark}"`)}];`,
    outcome: ({ agent }, mark) => [agent(`one${mark}`), agent(`two${mark}`)],
  },
  reply: {
    uses: "agent, waitForReply",
    catches: true,
    body: (mark) => `let answered = true;
    try {
      await waitForReply({ timeoutMs: 60000 });
    } catch {
      answered = false;
    }
    return [answered, await ${explore(`"one${mark}"`)}];`,
    outcome: ({ agent, reply }, mark) => {
      const answered = succeeds(reply);
      return [answered, agent(`one${mark}`)];
    },
  },
  limited: {
    uses: "agent, parallel",
    body: (mark) => `return await parallel([
      ${["one", "two", "three", "four"].map((name) => explore(`"${name}${mark}"`)).join(",\n      ")},
    ]);`,
    outcome: ({ agent }, mark) =>
      ["one", "two", "three", "four"].map((name) => agent(`${name}${mark}`)),
  },
  nested: {
    uses: "agent, parallel, phase, pipeline",
    body: (mark) => `return await phase("outer", async () =>
      parallel([
        pipeline(["left", "right"], async (side) => ${explore(`\`\${side}${mark}\``)}, { concurrency: 2 }),
        parallel([${explore(`"inner${mark}"`)}]),
      ]),
    );`,
    outcome: ({ agent }, mark) => [
      [agent(`left${mark}`), agent(`right${mark}`)],
      [agent(`inner${mark}`)],
    ],
  },
  loop: {
    uses: "agent",
    body: (mark) => `const answers = [];
    for (const round of [1, 2, 3]) answers.push(await ${explore(`\`round \${round}${mark}\``)});
    return answers;`,
    outcome: ({ agent }, mark) => [1, 2, 3].map((round) => agent(`round ${round}${mark}`)),
  },
  retry: {
    uses: "agent",
    catches: true,
    body: (mark) => `try {
      return await ${explore(`"one${mark}"`)};
    } catch (error) {
      return [error.message, await ${explore(`\`after \${error.message}${mark}\``)}];
    }`,
    outcome({ agent }, mark) {
      try {
        return agent(`one${mark}`);
      } catch (error) {
        if (!(error instanceof StepFailed)) throw error;
        return [error.message, agent(`after ${error.message}${mark}`)];
      }
    },
  },
  over: {
    uses: "agent",
    maxConcurrent: 1,
    maxTotal: 2,
    body: (mark) => `const answers = [];
    for (const round of [1, 2, 3]) answers.push(await ${explore(`\`round \${round}${mark}\``)});
    return answers;`,
    outcome: ({ agent }, mark) => [1, 2, 3].map((round) => agent(`round ${round}${mark}`)),
  },
  options: {
    uses: "agent",
    body: (mark) => `return await agent("Größe${mark}", ${JSON.stringify(AGENT_OPTIONS)});`,
    outcome: ({ agent }, mark) => agent(`Größe${mark}`),
  },
  large: {
    uses: "agent",
    body: (mark) => `const first = await ${explore(`"large${mark}"`)};
    return [first, await ${explore(`"two${mark}"`)}];`,
    outcome: ({ agent }, mark) => [agent(`large${mark}`), agent(`two${mark}`)],
  },
};

export const PLAN_NAMES: readonly string[] = Object.keys(PLANS);

function succeeds(step: () => void): boolean {
  try {
    step();
    return true;
  } catch (error) {
    if (error instanceof StepFailed) return false;
    throw error;
  }
}

/**
 * The answer of an agent that works on a prompt for the nth time. A second one can answer differently. It has
 * a character of several bytes, which a pipe can cut apart.
 */
export function answerTo(prompt: string, execution = 1): string {
  const answer = `réponse to ${prompt}${execution === 1 ? "" : ` (${execution})`}`;
  return prompt.startsWith("large") ? `${answer} ${LARGE_ANSWER}` : answer;
}

export function planNamed(name: string): Plan {
  const plan = name === "quick" ? QUICK : PLANS[name];
  if (!plan) throw new Error(`No workflow is named ${name}`);
  return plan;
}

export function markOf(version: number): string {
  return version === 1 ? "" : ` v${version}`;
}

export function agentLimits({
  maxConcurrent = DEFAULT_AGENTS.maxConcurrent,
  maxTotal = DEFAULT_AGENTS.maxTotal,
}: Plan) {
  return { maxConcurrent, maxTotal };
}

export function planSource(
  plan: Plan,
  // Longer than a case, so a lost agent shows as a run that never ends and a frozen process times nothing out.
  { version = 1, idleTimeoutMs = IDLE_TIMEOUT_MS } = {},
): string {
  return `import { defineWorkflow } from "@lilac/workflow";
export default defineWorkflow({
  name: "simulated",
  description: "Version ${version}",
  input: { type: "object" },
  resources: {
    agents: ${JSON.stringify(agentLimits(plan))},
    maxNestingDepth: 4,
    operationIdleTimeoutMs: ${idleTimeoutMs},
    waits: ["reply", "sleep"],
  },
  async run({ ${plan.uses} }) {
    ${plan.body(markOf(version))}
  },
});
`;
}
