import type { Generation } from "../../engine/simulation";
import type { Domain } from "../../engine/decisions";
import { running } from "../../engine/globals";
import type { SimulatedProcess } from "../../engine/process";
import type { ClientSession } from "../../models/native-client";
import { isUnfinished } from "../../models/native-history";
import { Actions } from "./actions";
import { readyTurns, unread } from "./checks";
import { viewOf, type Scene } from "./scene";
import type { Role } from "./sharing";

const GAPS: Domain = [100, 0, 1_000, 6_000, 40_000];
const TARGETS = [1, 2, 3, 5];
/** Longer than `REPLAY_AGE_MS` in the native store, and than the retention of a case that has one. */
const DAY_MS = 24 * 60 * 60_000;
/** On both sides of the week after which a server can delete a conversation. */
const ABSENCES: Domain = [8 * DAY_MS, 5 * DAY_MS];
/** A run is short, so this has to be more likely than everything that is possible at any time. */
const WHILE_BUSY: readonly string[] = [
  ...Array<string>(8).fill("steer"),
  ...Array<string>(12).fill("followup"),
  ...Array<string>(4).fill("stop"),
];
/** What a user does with a new text. */
const WRITTEN: ReadonlySet<string> = new Set([
  "prompt",
  "steer",
  "followup",
  "create",
  "type",
  "attach",
  "send files",
]);
const AWAKE: Domain = [0, 5_000, 60_000];
/** When a client opens again after everything stood still. Maintenance runs a minute after the start. */
const RETURNS: Domain = [1_000, 70_000];
const NO_CLIENT_MS = 1_000;
const SESSION_ACTS: readonly string[] = [
  ...Array<string>(4).fill("sign out"),
  ...Array<string>(2).fill("sign out everywhere"),
  ...Array<string>(2).fill("sign out a device"),
];
const SHARING = ["share", "share", "share", "shut", "shut", "shut"];
const ROLES: readonly Role[] = ["edit", "read"];
/** What a user does while the files of a message are on their way. A number closes the page after so long. */
const PATIENCE: Domain = ["stays", 0, 300, 3_000];

export type WorkloadOptions = {
  readonly actions: number;
  /** Everything stands still for days, once in a case. */
  readonly absence: boolean;
  /** The conversations with a text in their field. */
  readonly drafts: ReadonlyMap<string, unknown>;
  /** Whether this tab has no connection to the browser database at the moment. */
  readonly isCutOff: (tab: Generation) => boolean;
  /** This tab opens again after its first action, whatever it is. */
  readonly reloads: string | undefined;
  /** What a user writes with this action. By default, only its name. */
  readonly textOf?: (name: string) => string;
  /** What a client with a connection does more often, and how many more times it is in the list. */
  readonly more?: Readonly<Record<string, number>>;
};

/** The users: one after another does something that is possible at that moment. */
export class Workload {
  readonly actions: Actions;
  #performed = 0;
  #wasAbsent = false;

  constructor(
    private readonly scene: Scene,
    private readonly people: readonly SimulatedProcess[],
    private readonly options: WorkloadOptions,
  ) {
    this.actions = new Actions(scene);
  }

  get done(): boolean {
    return this.#performed >= this.options.actions;
  }

  start(): void {
    this.#schedule(1);
  }

  #schedule(index: number): void {
    const { simulation } = this.scene;
    const gap = Number(simulation.choose(`wait:action-${index}`, GAPS));
    this.#at(index, gap);
  }

  #at(index: number, delay: number): void {
    const { simulation } = this.scene;
    simulation.schedule({
      id: simulation.uniqueId(`action-${index} is due`),
      at: simulation.now + delay,
      owner: undefined,
      run: () => {
        const open = this.scene.live.filter(
          (session) => session.client && !this.scene.isFrozen(session),
        );
        if (open.length === 0) return this.#at(index, NO_CLIENT_MS);
        if (index < this.options.actions) this.#schedule(index + 1);
        this.#perform(index, open);
        this.#performed = index;
      },
    });
  }

  #perform(index: number, open: readonly ClientSession[]): void {
    const { simulation, sessions } = this.scene;
    const key = `action-${index}`;
    const { reloads } = this.options;
    if (reloads && index === 1 && sessions.get(reloads)?.generation.alive)
      return this.#process(reloads).restart();
    const name = String(
      simulation.choose(`who:${key}`, open.map((session) => session.name) as [string]),
    );
    const session = open.find((candidate) => candidate.name === name)!;
    const what = String(simulation.choose(`what:${key}`, this.#possible(session) as [string]));
    this.#do(session, what, index);
  }

  /** The page hears that it ends, unlike one that crashes. */
  reload(session: ClientSession, downtime?: number): void {
    const { generation, browser, name } = session;
    running.run(generation, () => browser.leave());
    // Opening the database takes longer than a page has when it goes.
    if (!this.options.isCutOff(generation)) {
      if (session.page) this.scene.record.leaves(generation.id);
      this.scene.files?.leaves(session);
    }
    // What the page does without waiting still happens.
    generation.after("leaves", 0, () => this.#process(name).restart(downtime));
  }

  #process(name: string): SimulatedProcess {
    return this.people.find((process) => process.name === name)!;
  }

  /** What the page offers now. An action that finds the likeliest races is in the list more than once. */
  #possible(session: ClientSession): string[] {
    const { history, sharing } = this.scene;
    if (session.user === sharing?.guest) return this.#possibleForGuest(session);
    const view = viewOf(session);
    const turns = readyTurns(view);
    const threads = this.#listed(session);
    const names: string[] = [];
    if (view?.checkpoint) names.push("prompt");
    if (session.threadId && session.isBusy(session.threadId)) names.push(...WHILE_BUSY);
    else if (view?.checkpoint) {
      names.push("prompt", "prompt", "prompt", "prompt", "prompt");
      if (turns.length > 0) names.push("rewind", "rewind");
    }
    if (unread(view).length > 0) names.push("read", "read");
    if (threads.some((id) => id !== session.threadId)) names.push("open", "open");
    if (session.page?.unconfirmed.some(({ isBusy }) => !isBusy)) names.push("confirm", "confirm");
    if (session.page && session.threadId) {
      names.push("type", "type");
      if (this.options.drafts.has(session.threadId)) names.push("send draft", "send draft");
    }
    if (this.scene.files && session.page && session.threadId)
      names.push(...this.#withFiles(session, view?.checkpoint !== undefined));
    if (this.scene.signOuts && session.client?.connectionState === "online")
      names.push(...SESSION_ACTS.filter((name) => session.signIn || name !== "sign out"));
    names.push("reload", "rename", session.browser.isHidden ? "show" : "hide");
    names.push(session.browser.onLine ? "unplug" : "plug in");
    if (session.client?.connectionState === "online") names.push("create");
    if (this.#deletable(session).length > 0) names.push("archive", "delete");
    const waits = history.inputs.some(
      (input) =>
        input.threadId === session.threadId && isUnfinished(input) && input.state === "queued",
    );
    if (waits) names.push("unqueue", "unqueue");
    if (this.options.absence && !this.#wasAbsent) names.push("leave", "leave", "leave");
    if (sharing && view?.checkpoint) names.push(...SHARING);
    if (session.client?.connectionState !== "online") return names;
    for (const [name, times] of Object.entries(this.options.more ?? {}))
      if (names.includes(name)) names.push(...Array<string>(times).fill(name));
    return names;
  }

  /** The other user writes and reads. What only changes a conversation, the owner does. */
  #possibleForGuest(session: ClientSession): string[] {
    const { threadId } = session;
    const view = viewOf(session);
    const names = ["reload", session.browser.onLine ? "unplug" : "plug in"];
    const canWrite = threadId && this.scene.sharing!.canWrite(session.user, threadId);
    if (view?.checkpoint) names.push(...Array<string>(canWrite ? 8 : 3).fill("prompt"));
    if (threadId && session.isBusy(threadId)) names.push(...Array<string>(4).fill("steer"));
    if (unread(view).length > 0) names.push("read", "read");
    if (this.#listed(session).some((id) => id !== threadId)) names.push("open", "open", "open");
    if (session.client?.connectionState === "online") names.push("create", "create");
    return names;
  }

  #withFiles(session: ClientSession, isConnected: boolean): string[] {
    const names: string[] = [];
    if (isConnected)
      names.push(...Array<string>(16).fill("send files"), ...Array<string>(12).fill("attach"));
    if (session.page!.files.of(session.threadId!).length > 0)
      names.push("detach", "detach", ...Array<string>(4).fill("send draft"));
    if (this.scene.files!.visible(session).length > 0) names.push("look", "look");
    return names;
  }

  #listed(session: ClientSession): string[] {
    const { order } = this.scene.history;
    return (session.list?.threads ?? [])
      .filter(({ kind }) => kind !== "dm")
      .map(({ id }) => id)
      .sort((a, b) => order.indexOf(a) - order.indexOf(b));
  }

  /** The first conversation stays, because the case ends in it. The one on the page comes first. */
  #deletable(session: ClientSession): string[] {
    const { order } = this.scene.history;
    const threads = this.#listed(session).filter((id) => id !== order[0]);
    return threads.sort((a, b) => Number(b === session.threadId) - Number(a === session.threadId));
  }

  #choose<T extends string | number>(key: string, values: readonly T[]): T {
    return this.scene.simulation.choose(key, values as unknown as Domain) as T;
  }

  #textOf(index: number): string {
    const name = `ask-${index}`;
    return this.options.textOf?.(name) ?? name;
  }

  #do(session: ClientSession, what: string, index: number): void {
    const { scene, actions } = this;
    const key = `action-${index}`;
    const name = WRITTEN.has(what) ? this.#textOf(index) : "";
    switch (what) {
      case "prompt":
      case "steer":
      case "followup":
        return scene.act(session, `sends ${name} as ${what}`, () =>
          actions.writeAndSend(session, name, what),
        );
      case "create":
        return scene.act(session, `begins a conversation with ${name}`, () =>
          actions.create(session, name),
        );
      case "read":
        return scene.act(session, "reads on", () => actions.read(session));
      case "stop":
        return scene.act(session, "stops the run", () => actions.stop(session));
      case "unqueue":
        return scene.act(session, "removes a queued message", () => actions.unqueue(session));
      case "type":
        return scene.act(session, `writes ${name}`, () => actions.write(session, name));
      case "attach":
        return scene.act(session, `adds a file for ${name}`, () => actions.attach(session, name));
      case "detach":
        return scene.act(session, "takes a file away", () => actions.detach(session));
      case "send files":
        return this.#sendFiles(session, name);
      case "look": {
        const id = scene.files!.visible(session).at(-1)!;
        return scene.act(session, "opens a file", () => actions.look(session, id));
      }
      case "sign out":
      case "sign out everywhere":
        return scene.act(session, `begins to ${what}`, () =>
          actions.signOut(session, what !== "sign out"),
        );
      case "sign out a device":
        return scene.act(session, "signs out another device", () => actions.signOutDevice(session));
      case "send draft":
        return scene.act(session, "sends what it wrote", () => actions.sendDraft(session));
      case "confirm": {
        const waiting = session.page!.unconfirmed.find(({ isBusy }) => !isBusy)!.entry.text;
        return scene.act(session, `sends ${waiting} again`, () =>
          actions.confirm(session, waiting),
        );
      }
      case "hide":
      case "show":
        session.generation.note(what === "hide" ? "is hidden" : "is shown");
        return running.run(session.generation, () => session.browser[what]());
      case "unplug":
      case "plug in":
        return scene.setNetwork(session, what === "plug in");
      case "reload":
        return this.reload(session);
      case "leave":
        return this.#leave(session, key);
      case "share":
      case "shut": {
        const threadId = session.threadId!;
        const role = what === "shut" ? undefined : this.#choose(`role:${key}`, ROLES);
        const where = scene.nameOf(threadId);
        return scene.act(session, role ? `shares ${where} to ${role}` : `shuts ${where}`, () =>
          actions.share(session, threadId, role),
        );
      }
      case "rewind": {
        const turns = readyTurns(viewOf(session)).length;
        const targets = TARGETS.filter((target) => target <= turns);
        const target = this.#choose(`target:${key}`, targets);
        return this.rewind(session, target);
      }
      default:
        return this.#manage(session, what, key, index);
    }
  }

  rewind(session: ClientSession, target: number): void {
    this.scene.act(session, `rewinds to turn -${target}`, () =>
      this.actions.rewind(session, target),
    );
  }

  /** The page can close while the files are on their way. */
  #sendFiles(session: ClientSession, name: string): void {
    const { scene, actions } = this;
    scene.act(session, `sends ${name} with files`, async () => {
      const attached = await actions.attach(session, name);
      if (attached !== "attached") return attached;
      const patience = scene.simulation.choose(`patience:${name}`, PATIENCE);
      if (typeof patience === "number")
        session.generation.after("loses patience", patience, () => this.reload(session));
      return actions.sendDraft(session);
    });
  }

  #manage(session: ClientSession, what: string, key: string, index: number): void {
    const { scene, actions } = this;
    const threads =
      what === "rename" || what === "open" ? this.#listed(session) : this.#deletable(session);
    const others = threads.filter((id) => what !== "open" || id !== session.threadId);
    if (others.length === 0) return scene.simulation.note(`${session.name} has no conversation`);
    const names = others.map((id) => scene.history.order.indexOf(id));
    const chosen = this.#choose(`thread:${key}`, names);
    const threadId = others[names.indexOf(chosen)] ?? others[0]!;
    const where = scene.nameOf(threadId);
    switch (what) {
      case "open":
        return scene.act(session, `opens ${where}`, () => session.open(threadId));
      case "rename":
        return scene.act(session, `renames ${where}`, () =>
          actions.change(session, threadId, { title: `Title ${index}` }),
        );
      case "archive": {
        const archived = !session.list!.threads.find(({ id }) => id === threadId)!.archived;
        return scene.act(session, `${archived ? "archives" : "restores"} ${where}`, () =>
          actions.change(session, threadId, { archived }),
        );
      }
      default:
        return scene.act(session, `deletes ${where}`, () =>
          actions.abandon(session, threadId, this.#textOf(index)),
        );
    }
  }

  /** This client is closed for days. For a while the others go on, and then every machine sleeps. */
  #leave(session: ClientSession, key: string): void {
    const { simulation } = this.scene;
    this.#wasAbsent = true;
    const awake = Number(simulation.choose(`awake:${key}`, AWAKE));
    const absence = Number(simulation.choose(`absence:${key}`, ABSENCES));
    simulation.schedule({
      id: "every machine sleeps",
      at: simulation.now + awake,
      owner: undefined,
      run: () => simulation.suspend(absence),
    });
    this.reload(session, awake + Number(simulation.choose(`return:${key}`, RETURNS)));
  }
}
