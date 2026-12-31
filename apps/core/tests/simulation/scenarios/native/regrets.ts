import type { Domain } from "../../engine/decisions";
import type { SimulatedJobs } from "../../models/jobs";
import type { ClientSession } from "../../models/native-client";
import { readyTurns } from "../client/checks";
import { viewOf, type Scene } from "../client/scene";
import type { Check } from "../core/state";
import type { NativeState } from "./state";

const DECISIONS: Domain = ["keeps", "rewinds"];

/** Users who take a message back while a job that it has begun still works. They seldom meet one by accident. */
export class Regrets implements Check {
  readonly #asked = new Set<string>();

  constructor(
    private readonly state: NativeState,
    private readonly jobs: SimulatedJobs,
    private readonly scene: () => Scene,
    private readonly rewind: (session: ClientSession, target: number) => void,
  ) {}

  check(): void {
    for (const { program } of this.jobs.processes.alive) {
      const message = this.jobs.jobs.get(program.name)?.message;
      if (message === undefined || this.#asked.has(program.name)) continue;
      this.#offer(program.name, message);
    }
  }

  #offer(job: string, message: string): void {
    const scene = this.scene();
    const threadId = this.state.threadOf(message);
    const turnId = this.state.history.inputs.find(
      ({ text }) => text.split(/[ ,]/u)[0] === message,
    )?.turnId;
    for (const session of scene.live) {
      if (session.client?.connectionState !== "online" || scene.isFrozen(session)) continue;
      if (!threadId || session.threadId !== threadId || session.isBusy(threadId)) continue;
      const turns = readyTurns(viewOf(session));
      const index = turns.findIndex((turn) => turn.turnId === turnId);
      if (index < 0) continue;
      this.#asked.add(job);
      if (this.state.simulation.choose(`regret:${job}`, DECISIONS) === "rewinds")
        this.rewind(session, turns.length - index);
      return;
    }
  }
}
