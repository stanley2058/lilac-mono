import type { DecisionValue, Domain } from "../../engine/decisions";
import { CoreSettings, MODELS, SPARE_MODEL, type Settings } from "../../models/core-settings";
import type { CoreProduction } from "../../production";
import type { Check, CoreState } from "./state";

const CHANGES: Domain = ["none", "model", "instruction", "mode"];
const MOST_CHANGES = 3;
/** How long the watcher of create-core-runtime.ts waits. A run or a message that comes before looks for itself. */
const WATCHER_MS = 200;
/** A user can ask for the first, and RetryChecks knows when a run may turn to the second. */
const OTHER_MODELS: readonly string[] = [MODELS[1], SPARE_MODEL];

/** Somebody who edits the configuration while Core runs, and a check that each run follows it. */
export class SettingsEditor implements Check {
  readonly settings: CoreSettings;
  #changes = 0;
  #checked = 0;
  /** By request, which entry of the history was the newest before it. */
  readonly #begins = new Map<string, number>();
  #newest = 0;

  constructor(
    private readonly state: CoreState,
    input: {
      readonly production: CoreProduction;
      /** The data directory of Core. */
      readonly directory: string;
      readonly first: Settings;
      /** What the file says of all that. */
      readonly configure: (settings: Settings) => object;
    },
  ) {
    const { production, directory, first, configure } = input;
    const now = (): number => state.simulation.now;
    this.settings = new CoreSettings(production, directory, configure, first, now);
  }

  /** The scenario asks this after each event, as it asks for crashes. */
  disturbAround(event: string): void {
    const { state } = this;
    if (this.#changes === MOST_CHANGES || !state.live) return;
    this.#change(state.simulation.choose(`settings:core@${event}`, CHANGES));
  }

  /** An edit just before a message, which then comes before the watcher. */
  before(message: string): void {
    if (this.#changes === MOST_CHANGES || !this.state.live) return;
    this.#change(this.state.simulation.choose(`tune:${message}`, CHANGES));
  }

  #change(change: DecisionValue): void {
    const { state } = this;
    if (change === "none" || !state.live) return;
    this.#changes += 1;
    this.settings.change(this.#changed(String(change)));
    state.simulation.note(`settings change: ${change} to ${JSON.stringify(this.settings.current)}`);
    const { generation } = state.live;
    if (!generation.alive) return;
    generation.after("watcher of settings", WATCHER_MS, () =>
      generation.task("reload of settings", async () => void (await this.settings.reload())),
    );
  }

  #changed(change: string): Partial<Settings> {
    switch (change) {
      case "model":
        return { model: `openai/other-${this.#changes}` };
      case "instruction":
        return { instruction: `instruction-${this.#changes}` };
      default:
        return { routing: "active" };
    }
  }

  /** A run follows what the file said at some moment between its request and its begin. */
  check(): void {
    const { model, requests, simulation } = this.state;
    for (const id of requests.keys()) if (!this.#begins.has(id)) this.#begins.set(id, this.#newest);
    this.#newest = this.settings.history.length - 1;
    for (const call of model.calls.slice(this.#checked)) {
      this.#checked += 1;
      const request = requests.get(call.deliveryId);
      if (!request || request.inputs.length === 0) continue;
      const { setup } = call;
      const { history } = this.settings;
      const valid = history.slice(this.#begins.get(request.id)).filter(({ at }) => at <= setup.at);
      const follows = valid.some(
        ({ settings }) =>
          (settings.model === call.model || OTHER_MODELS.includes(call.model)) &&
          setup.system.includes(settings.instruction),
      );
      if (follows) continue;
      simulation.violation({
        invariant: "run-follows-settings",
        operation: request.queue,
        detail: `${request.requestId} runs with ${call.model}, but the settings were ${valid
          .map(({ settings }) => `${settings.model} ${settings.instruction}`)
          .join(", then ")}`,
      });
    }
  }
}
