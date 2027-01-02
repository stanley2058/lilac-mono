import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { CoreProduction } from "../production";
import { settingsFor, type Conduct } from "./model-conduct";
import type { Safety } from "./tools/safety";
import { heartbeatConfig, type HeartbeatPlan } from "./core-heartbeat";

/** The one that Core takes by itself, and one that a user can ask for. */
export const MODELS = ["openai/simulated", "openai/other"] as const;
/** The name under which an agent can take the second one for a subagent. */
export const AGENT_MODEL = "other";
/** The one that Core takes when the first one fails, if the case has it. */
export const SPARE_MODEL = "openai/spare";
const CAPABILITY = {
  attachment: true,
  modalities: { input: ["text", "image", "pdf"], output: ["text"] },
} as const;

export type Settings = {
  readonly model: string;
  /** A line in the instructions of the agent. Empty as long as Core has only its own templates. */
  readonly instruction: string;
  readonly routing: "mention" | "active";
  readonly safety?: Safety;
};

/** What the configuration file of a case says. */
export function configFile(input: {
  readonly model: string;
  readonly routing: Settings["routing"];
  /** By the ID of the session. */
  readonly safety?: Safety;
  readonly discord: object;
  readonly heartbeat: HeartbeatPlan | undefined;
  readonly hasGate: boolean;
  /** Whether the tool that edits files finds lines by their anchors. */
  readonly hasAnchors: boolean;
  readonly conduct?: Conduct;
}): object {
  const {
    model,
    routing,
    safety = {},
    discord,
    heartbeat,
    hasGate,
    hasAnchors,
    conduct = "plain",
  } = input;
  const { idleTimeoutMs, limit, fallback } = settingsFor(conduct);
  const capability = { ...CAPABILITY, limit };
  return {
    configVersion: 2,
    agent: { idleTimeoutMs },
    tools: { editFile: { hashline: hasAnchors } },
    models: {
      main: { model, ...(fallback ? { fallback } : {}) },
      def: { [AGENT_MODEL]: { model: MODELS[1], agentCanSelect: true } },
      // Otherwise each instance reads a catalog from the network.
      capability: {
        forceUnknownProviders: ["openai"],
        overrides: Object.fromEntries(
          [...MODELS, SPARE_MODEL, model].map((spec) => [spec, capability]),
        ),
      },
    },
    surface: {
      router: {
        defaultMode: routing,
        ...(hasGate ? { activeGate: { enabled: true } } : {}),
        sessionModes: Object.fromEntries(
          Object.entries(safety).map(([session, safetyMode]) => [session, { safetyMode }]),
        ),
      },
      discord,
      ...(heartbeat ? { heartbeat: heartbeatConfig(heartbeat) } : {}),
    },
  };
}

/**
 * Production finds its data directory over its environment, which belongs to the whole process of the simulator. So a
 * case takes it over, and calls the result to give it back.
 */
export function takeDataDirectory(core: CoreProduction, directory: string): () => void {
  const env = core.config.env as { dataDir: string };
  const { dataDir } = env;
  const { DATA_DIR } = process.env;
  env.dataDir = directory;
  process.env.DATA_DIR = directory;
  return () => {
    env.dataDir = dataDir;
    if (DATA_DIR === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = DATA_DIR;
  };
}

/**
 * The configuration of Core as a file that somebody edits while it runs. Core reads it with its own loader, which
 * looks at the file again for each request. It must lie in the data directory of Core.
 */
export class CoreSettings {
  /** All that the file has said, the latest last. */
  readonly history: Array<{ readonly at: number; readonly settings: Settings }> = [];

  constructor(
    private readonly core: CoreProduction,
    private readonly directory: string,
    /** Everything else that the file says. */
    private readonly configure: (settings: Settings) => object,
    first: Settings,
    private readonly now: () => number,
  ) {
    this.#write(first);
  }

  get current(): Settings {
    return this.history.at(-1)!.settings;
  }

  /** Somebody saves the file. */
  change(change: Partial<Settings>): void {
    this.#write({ ...this.current, ...change });
  }

  /** Core notices a change of the file, as its watcher does, or reads it when it starts. */
  async reload(): Promise<CoreConfig> {
    return this.core.config.getCoreConfig({ forceReload: true });
  }

  async read(): Promise<CoreConfig> {
    return this.core.config.getCoreConfig();
  }

  #write(settings: Settings): void {
    const before = this.history.at(-1)?.settings;
    this.history.push({ at: this.now(), settings });
    // Production tells two versions apart by their size too, and the clock of the host is not exact.
    const padding = "#".repeat(this.history.length);
    const prompts = path.join(this.directory, "prompts");
    mkdirSync(prompts, { recursive: true });
    if (settings.instruction !== before?.instruction && settings.instruction)
      this.#replace(path.join(prompts, "USER.md"), `${settings.instruction}\n${padding}\n`);
    // Somebody who edits a prompt does not touch the configuration.
    const isOnlyPrompt =
      settings.model === before?.model &&
      settings.routing === before.routing &&
      settings.safety === before.safety;
    if (isOnlyPrompt) return;
    this.#replace(
      path.join(this.directory, "core-config.yaml"),
      `${JSON.stringify(this.configure(settings))}\n${padding}\n`,
    );
  }

  #replace(file: string, text: string): void {
    writeFileSync(`${file}.next`, text);
    renameSync(`${file}.next`, file);
  }
}
