import path from "node:path";
import type { Domain } from "../../engine/decisions";
import { StoredRows } from "../../models/sqlite-rows";
import { ELSEWHERE } from "../../models/tools/restricted-plan";
import type { Place } from "../../models/tools/restricted-plan";
import type { SafetyMode } from "../../models/tools/safety";
import type { EquippedRun } from "../../models/tools/steps";
import { DATABASES, GUEST, OWNER } from "../../native-production";
import type { Scene } from "../client/scene";
import type { SafetyView } from "../core/safety-checks";
import type { Check } from "../core/state";
import type { NativeState } from "./state";

const CHANGES: Domain = ["none", "safety"];
const DELAYS: Domain = [3_000, 0, 30, 20_000];
const MODES: Readonly<Record<string, SafetyMode>> = { full: "trusted", restricted: "restricted" };
const NOBODY = "native:00000000-0000-4000-8000-000000000000";

type Entry = { readonly at: number; readonly mode: SafetyMode };

/** Who begins the conversations of a case with a guest, who has to do without the tools for files. */
export function startersFor(safety: string): readonly string[] {
  return safety === "restricted" ? [GUEST, GUEST] : [GUEST, OWNER];
}

/**
 * A conversation has the tools that the person may use who began it, whoever writes in it. The owner can change that
 * for a guest at any time. A message keeps what was so when its run was prepared.
 */
export class NativeSafety implements SafetyView, Check {
  readonly mayLoseItsMode = false;
  readonly #users: StoredRows;
  readonly #history: Entry[] = [];
  readonly #offered = new Set<string>();
  readonly #pinned = new Map<string, SafetyMode>();
  #known: unknown;

  constructor(
    private readonly state: NativeState,
    private readonly scene: () => Scene,
  ) {
    const file = path.join(state.directory, DATABASES.native);
    this.#users = new StoredRows(state.simulation, file, "native_records");
  }

  #modeNow(): SafetyMode {
    const [row] = this.#users.read<{ mode: string }>(
      "SELECT json_extract(data_json, '$.value.toolMode') AS mode FROM native_records WHERE kind = 'user' AND id = ?",
      GUEST,
    );
    return MODES[row!.mode]!;
  }

  #modesBetween(since: number, until: number): ReadonlySet<SafetyMode> {
    const valid = this.#history.filter(
      ({ at }, index) => at <= until && (this.#history[index + 1]?.at ?? Infinity) >= since,
    );
    return new Set(valid.map(({ mode }) => mode));
  }

  #starterOf(threadId: string): string {
    return this.state.history.thread(threadId).starterId;
  }

  modesFor({ requestId, at }: EquippedRun): ReadonlySet<SafetyMode> {
    const input = this.state.history.inputs.find(
      (one) => one.requestId === requestId && one.mode !== "steer",
    );
    if (!input || this.#starterOf(input.threadId) === OWNER) return new Set(["trusted"]);
    const pinned = input.pinnedToolMode && MODES[input.pinnedToolMode];
    return pinned ? new Set([pinned]) : this.#modesBetween(input.createdAt, at);
  }

  isForUser({ requestId }: EquippedRun): boolean {
    return requestId.startsWith("native:");
  }

  conversationsIn(text: string): readonly string[] {
    return (text.match(/ask-[a-z0-9]+/gu) ?? []).flatMap((name) => this.state.threadOf(name) ?? []);
  }

  sentElsewhere(): string | undefined {
    const { history } = this.state;
    const shown = [...history.threads.values()]
      .filter(({ deleted }) => !deleted)
      .flatMap(({ id }) => history.latest(id).turns)
      .flatMap(({ messages }) => [...messages.values()])
      .find((message) => message.startsWith(`assistant: ${ELSEWHERE}`));
    return shown ?? history.inputs.find(({ text }) => text.startsWith(ELSEWHERE))?.text;
  }

  placeOf(outside: string, sessionId: string): Place {
    const others = this.state.history.order
      .map((id) => `native:${id}`)
      .filter((id) => id !== sessionId);
    return { outside, others: others.length > 0 ? others : [NOBODY] };
  }

  check(): void {
    const { history, simulation, parameters } = this.state;
    const mode = this.#modeNow();
    if (this.#history.at(-1)?.mode !== mode) {
      this.#history.push({ at: simulation.now, mode });
      if (this.#history.length > 1) simulation.note(`the guest is ${mode}`);
    }
    if (this.#known === history.inputs) return;
    this.#known = history.inputs;
    this.#requirePins();
    this.#requireOwnConversations();
    if (parameters.safety === "changes") this.#offer();
  }

  /** A run that is prepared has the mode of that moment, and one that joins another the mode of that one. */
  #requirePins(): void {
    const { history, simulation } = this.state;
    for (const { id, threadId, text, pinnedToolMode, mode, runId, createdAt } of history.inputs) {
      const pinned = pinnedToolMode && MODES[pinnedToolMode];
      if (!pinned) continue;
      const before = this.#pinned.get(id);
      this.#pinned.set(id, pinned);
      if (before === pinned) continue;
      const active = history.inputs.find((one) => one.requestId === runId)?.pinnedToolMode;
      const allowed =
        mode === "steer" && active
          ? new Set([MODES[active]!])
          : this.#starterOf(threadId) === OWNER
            ? new Set<SafetyMode>(["trusted"])
            : this.#modesBetween(createdAt, simulation.now);
      if (allowed.has(pinned)) continue;
      simulation.violation({
        invariant: "message-has-the-mode-of-its-conversation",
        operation: mode,
        detail: `${text} is ${pinned} in a conversation that is ${[...allowed].join(" or ")}`,
      });
    }
  }

  /** A guest without all tools would get them in the conversation of somebody who has them. */
  #requireOwnConversations(): void {
    for (const { authorId, threadId, createdAt, text } of this.state.history.inputs) {
      if (authorId !== GUEST || this.#starterOf(threadId) === GUEST) continue;
      if (this.#modesBetween(createdAt, createdAt).has("trusted")) continue;
      this.state.simulation.violation({
        invariant: "restricted-guest-stays-at-home",
        operation: "message",
        detail: `A restricted guest writes ${text} in a conversation of the owner`,
      });
    }
  }

  #offer(): void {
    const { history, simulation } = this.state;
    for (const { id, threadId, text } of history.inputs) {
      if (this.#offered.has(id) || this.#starterOf(threadId) === OWNER) continue;
      this.#offered.add(id);
      const name = /^ask-\w+/u.exec(text)?.[0];
      if (!name || simulation.faultsStopped) continue;
      if (simulation.choose(`safety:after(${name})`, CHANGES) === "none") continue;
      simulation.schedule({
        id: `the owner thinks of the guest because of ${name}`,
        at: simulation.now + Number(simulation.choose(`quit:safety(${name})`, DELAYS)),
        owner: undefined,
        run: () => this.#change(),
      });
    }
  }

  #change(): void {
    const scene = this.scene();
    const session = scene.live.find(
      (one) =>
        one.user === OWNER && one.client?.connectionState === "online" && !scene.isFrozen(one),
    );
    const users = session?.client?.rpc?.users;
    if (!session || !users) return;
    const toolMode = this.#history.at(-1)!.mode === "trusted" ? "restricted" : "full";
    scene.act(session, `makes the guest ${toolMode}`, () =>
      users.setToolMode({ userId: GUEST, toolMode }),
    );
  }

  close(): void {
    this.#users.close();
  }
}
