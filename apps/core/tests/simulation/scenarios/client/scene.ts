import { running } from "../../engine/globals";
import type { Simulation } from "../../engine/simulation";
import type { FileChecks } from "./files";
import type { ClientSession } from "../../models/native-client";
import type { AuthoritativeHistory } from "../../models/native-history";
import type { AnswerSource } from "../../models/native-ledger";
import type { SimulatedWebServer } from "../../models/web-server";
import type { ClientThread, NativeProduction } from "../../native-production";
import { UserRecord } from "./record";
import type { Sharing } from "./sharing";
import type { SignOuts } from "./sign-out";

/** What the workload, the checks and the end of a case know in common. */
export class Scene {
  /** The last life of each client. */
  readonly sessions = new Map<string, ClientSession>();
  readonly opened: ClientSession[] = [];
  readonly record: UserRecord;
  /** Tells apart what starts from a state to which no action of a user leads. */
  suffix = "";
  /** Set when the users send files. */
  files: FileChecks | undefined;
  /** Set when the users have sessions. */
  signOuts: SignOuts | undefined;
  /** Set when a second user takes part. */
  sharing: Sharing | undefined;
  /** Set when some conversations are not for everybody, and nobody changes that. */
  isHidden: ((user: string, threadId: string) => boolean) | undefined;
  busy = 0;

  constructor(
    readonly simulation: Simulation,
    readonly native: NativeProduction,
    readonly history: AuthoritativeHistory,
    readonly answers: AnswerSource,
    readonly web: SimulatedWebServer,
    retentionMs: number | undefined,
  ) {
    this.record = new UserRecord(() => simulation.now, retentionMs);
  }

  /** The clients that run, in the order of their first start. */
  get live(): readonly ClientSession[] {
    return [...this.sessions.values()].filter(({ generation }) => generation.alive);
  }

  /** A page that stands still takes no input. */
  isFrozen({ generation }: ClientSession): boolean {
    return generation.pausedUntil > this.simulation.now;
  }

  add(session: ClientSession): void {
    this.sessions.set(session.name, session);
    this.opened.push(session);
  }

  nameOf(threadId: string): string {
    return `conversation ${this.history.order.indexOf(threadId) + 1}`;
  }

  /** The device of this client loses its network, or finds it again. */
  setNetwork({ name, generation, browser }: ClientSession, isUp: boolean): void {
    generation.note(isUp ? "is online again" : "is offline");
    if (isUp) this.web.plugIn(name);
    else this.web.unplug(name);
    running.run(generation, () => (isUp ? browser.findNetwork() : browser.loseNetwork()));
  }

  /** A user of this client does something, and the scenario waits for it to end. */
  act(session: ClientSession, what: string, work: () => Promise<unknown>): void {
    const { generation } = session;
    this.busy += 1;
    let open = true;
    const finish = (): void => {
      if (open) this.busy -= 1;
      open = false;
    };
    generation.onEnd(finish);
    generation.note(what);
    void running.run(generation, async () => {
      const outcome = await work().catch((error: unknown) =>
        error instanceof Error ? error.message : String(error),
      );
      generation.note(`${what}: ${typeof outcome === "string" ? outcome : "done"}`);
      finish();
    });
  }
}

export function viewOf(session: ClientSession): ClientThread | undefined {
  return session.threadId === undefined ? undefined : session.threads().get(session.threadId);
}

export function kindOf({ name }: ClientSession): string {
  if (name.startsWith("tab")) return "tab";
  return name === "cold" ? "cold client" : "client of its own";
}
