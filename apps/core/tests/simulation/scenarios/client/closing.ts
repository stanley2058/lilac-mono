import type { Generation } from "../../engine/simulation";
import type { SimulatedProcess } from "../../engine/process";
import { fileName } from "../../models/native-files";
import type { ClientSession } from "../../models/native-client";
import type { AnswerSource } from "../../models/native-ledger";
import { compareList, findDeletedView, unread } from "./checks";
import type { MessageFate } from "./fate";
import type { FailedFile, FileChecks } from "./files";
import { isLeftActive, KNOWN_FAULTS } from "./known-faults";
import type { Deletions } from "./deletions";
import type { PageChecks } from "./pages";
import { OWNER } from "../../native-production";
import { viewOf, type Scene } from "./scene";
import type { Workload } from "./workload";

/** The answer to a prompt while a rewind still runs, which can be one that a crashed client began. */
const REWINDING = "Thread history is changing";
const RESEND_MS = 5_000;
/** Core keeps a file that no message has for a day. Then its maintenance removes it. */
const DAY_AND_MORE_MS = 25 * 60 * 60_000;
const FILE_ATTEMPTS = 5;

type Stage = "live" | "read" | "reloaded" | "settled" | "probed" | "aged";

/** The end of a case: everyone reads one conversation in full, and once more after a new start. */
export class Closing {
  #stage: Stage = "live";
  active = false;
  /** The pages from before the last reload. */
  readonly #left = new Set<Generation>();
  #areFilesSeen = false;
  readonly #fileAttempts = new Map<string, number>();
  /** The conversation that everyone reads. */
  #threadId: string | undefined;

  constructor(
    private readonly scene: Scene,
    private readonly input: {
      readonly core: SimulatedProcess;
      readonly people: readonly SimulatedProcess[];
      readonly cold: SimulatedProcess;
      readonly workload: Workload;
      readonly ledger: Pick<AnswerSource, "open">;
      /** Whether this is the whole answer to a message. The agent of `client` writes it part by part. */
      readonly isAnswer?: (answer: string, text: string) => boolean;
      readonly fate: MessageFate;
      readonly pages: PageChecks;
      readonly deletions: Deletions;
      readonly address: (client: string, threadId: string) => void;
    },
  ) {}

  begin(): void {
    this.active = true;
    for (const session of this.scene.live) {
      const { browser, generation } = session;
      if (browser.isHidden) generation.after("comes back", 0, () => browser.show());
      if (!browser.onLine)
        generation.after("comes back", 0, () => this.scene.setNetwork(session, true));
    }
    this.scene.web.speedUp();
    this.scene.signOuts?.provider.recover();
    for (const { name } of this.input.people) this.scene.web.plugIn(name);
    const { simulation } = this.scene;
    simulation.schedule({
      id: "everyone looks",
      at: simulation.now,
      owner: undefined,
      run() {},
    });
  }

  outstanding(): readonly string[] {
    const waiting = this.#missing();
    if (waiting.length > 0 || !this.active) return waiting;
    if (this.#stage === "settled") return [];
    if (this.#stage === "aged") return this.scene.files!.leftOver();
    if (this.#stage !== "probed") return ["the clients are not compared yet"];
    if (!this.#isAnswered("ask-probe")) return ["the last prompt has no answer"];
    return this.scene.files ? ["the files are not a day old"] : [];
  }

  advance(): void {
    if (!this.active) return;
    this.#confirmMessages();
    if (this.scene.files) this.#finishFiles(this.scene.files);
    this.#shareAgain();
    if (
      this.#missing().length > 0 ||
      this.scene.live.some(({ generation }) => this.#left.has(generation))
    )
      return;
    const { scene, input } = this;
    const isLost = this.#threadId && this.scene.history.thread(this.#threadId).deleted;
    if (this.#stage === "live" || isLost) return this.#gather();
    for (const session of scene.live) {
      if (unread(viewOf(session)).length > 0)
        return scene.act(session, "reads on", () => input.workload.actions.read(session));
    }
    if (this.#stage === "read") {
      this.#stage = "reloaded";
      for (const session of scene.live) {
        this.#left.add(session.generation);
        input.workload.reload(session);
      }
      if (input.cold.starts === 0) input.cold.startAfter(0);
      return;
    }
    if (this.#stage === "probed" && scene.files && this.#isAnswered("ask-probe")) {
      this.#stage = "aged";
      return scene.simulation.suspend(DAY_AND_MORE_MS);
    }
    if (this.#stage !== "reloaded") return;
    if (scene.files && !this.#areFilesSeen) return this.#openFiles(scene.files);
    input.fate.checkEnds();
    this.#stage = "settled";
  }

  /** A user sends again what a page shows as not confirmed. */
  #confirmMessages(): void {
    const { scene, input } = this;
    if (scene.busy > 0 || scene.live.some((session) => scene.isFrozen(session))) return;
    for (const session of scene.live) {
      const waiting = session.page?.unconfirmed.find(({ isBusy }) => !isBusy);
      if (!waiting || session.client?.connectionState !== "online") continue;
      const { text } = waiting.entry;
      return scene.act(session, `sends ${text} again`, async () => {
        const outcome = await input.workload.actions.confirm(session, text);
        // The page opens a conversation that this message began.
        if (this.#threadId && session.threadId !== this.#threadId)
          await session.open(this.#threadId);
        return outcome;
      });
    }
  }

  /** Uploads again what failed, and takes a message out of the queue that nobody sends the files of. */
  #finishFiles(files: FileChecks): void {
    const { scene, input } = this;
    if (scene.busy > 0 || scene.live.some((session) => scene.isFrozen(session))) return;
    const online = scene.live.filter(({ client }) => client?.connectionState === "online");
    for (const session of online) {
      const failed = files.failed(session);
      if (failed && files.isGivenUp(failed.file)) return this.#takeAway(session, failed);
      if (failed) return this.#uploadAgain(session, failed);
    }
    const [abandoned] = files.abandoned();
    const [someone] = online;
    if (!abandoned || !someone || !KNOWN_FAULTS.has("abandoned-upload-holds-the-queue")) return;
    const { threadId, inputId } = abandoned;
    scene.act(someone, `gives up a message of ${scene.nameOf(threadId)}`, () =>
      input.workload.actions.remove(someone, threadId, inputId),
    );
  }

  /** Lets the author of a message write again, because the conversation waits for that message. */
  #shareAgain(): void {
    const { scene, input } = this;
    if (!KNOWN_FAULTS.has("steer-of-a-former-writer-holds-the-queue")) return;
    const blocked = scene.sharing?.blocked;
    const owner = scene.live.find(
      ({ user, client }) => user === OWNER && client?.connectionState === "online",
    );
    if (!blocked || !owner || scene.busy > 0 || scene.isFrozen(owner)) return;
    scene.act(owner, `shares ${scene.nameOf(blocked.threadId)} again`, () =>
      input.workload.actions.share(owner, blocked.threadId, "edit"),
    );
  }

  #takeAway(session: ClientSession, { threadId, file }: FailedFile): void {
    this.scene.act(session, `takes ${fileName(file)} away`, () =>
      this.input.workload.actions.detach(session, threadId, file.key),
    );
  }

  #uploadAgain(session: ClientSession, { threadId, file }: FailedFile): void {
    const attempt = (this.#fileAttempts.get(file.key) ?? 0) + 1;
    this.#fileAttempts.set(file.key, attempt);
    const { scene } = this;
    const name = fileName(file);
    if (attempt > FILE_ATTEMPTS)
      scene.simulation.violation({
        invariant: "a-file-can-be-uploaded",
        operation: "field",
        detail: `${session.name} cannot upload ${name}: ${file.error}`,
      });
    scene.act(session, `uploads ${name} again`, async () => {
      session.page?.files.retry(threadId, file.key);
      await new Promise<void>((resolve) => {
        session.generation.after("waits for the file", RESEND_MS, resolve);
      });
    });
  }

  #openFiles(files: FileChecks): void {
    const session = this.scene.live.find(({ name }) => name === "tab-1")!;
    this.scene.act(session, "opens the files", async () => {
      for (const threadId of files.left) await this.input.workload.actions.field(session, threadId);
      for (const id of files.visible(session)) {
        const outcome = await this.input.workload.actions.look(session, id);
        if (outcome !== "seen") this.scene.simulation.defect(`A file is ${outcome}`);
      }
      this.#areFilesSeen = true;
    });
  }

  /** Everyone opens the oldest conversation that is left. Retention can have deleted all of them. */
  #gather(): void {
    const { scene, input } = this;
    const { history } = scene;
    const kept = history.order.find((id) => {
      const { kind, deleted } = history.thread(id);
      if (history.broken.has(id)) return false;
      return kind !== "dm" && !deleted && !isLeftActive(history, id);
    });
    if (!kept) {
      const [session] = scene.live;
      return scene.act(session!, "begins the last conversation", () =>
        input.workload.actions.create(session!, "ask-last"),
      );
    }
    this.#threadId = kept;
    this.#stage = "read";
    for (const { name } of [...input.people, input.cold]) input.address(name, kept);
    for (const session of scene.live)
      if (scene.sharing?.canRead(session.user, kept) !== false)
        scene.act(session, `opens ${scene.nameOf(kept)}`, () => session.open(kept));
      else scene.act(session, "opens nothing", () => session.open(undefined));
  }

  #missing(): string[] {
    const { scene, input } = this;
    const waiting: string[] = [];
    if (!input.core.generation?.alive) waiting.push("core is down");
    if (!input.workload.done || scene.busy > 0) waiting.push("a user is not done");
    waiting.push(...input.ledger.open.map((name) => `${name} is not answered`));
    for (const { text, state, threadId } of scene.history.pendingInputs)
      if (!isLeftActive(scene.history, threadId)) waiting.push(`${text} is ${state}`);
    const { retentionMs } = scene.record;
    for (const { id, kind, deleted, updatedAt } of scene.history.threads.values()) {
      if (retentionMs === undefined || kind === "dm" || deleted) continue;
      if (scene.simulation.wallNow - updatedAt > retentionMs)
        waiting.push(`${scene.nameOf(id)} is not deleted, although it is old`);
    }
    for (const { threadId, turn } of scene.history.openTurns)
      waiting.push(`turn ${turn.position} of ${scene.nameOf(threadId)} is ${turn.state}`);
    const everyone = this.#stage === "live" || this.#stage === "read" ? [] : [input.cold];
    if (this.#stage === "reloaded") waiting.push(...input.pages.leftOver(input.deletions));
    for (const { name } of [...input.people, ...everyone]) {
      const session = scene.live.find((candidate) => candidate.name === name);
      waiting.push(...(session ? this.#behind(session) : [`${name} is not open`]));
    }
    return waiting;
  }

  #behind(session: ClientSession): string[] {
    const { suffix, history } = this.scene;
    const { client, name, threadId } = session;
    if (this.scene.isFrozen(session)) return [`${name} stands still`];
    if (client?.connectionState !== "online") return [`${name} is not online${suffix}`];
    const waiting = session.page?.unconfirmed.at(0);
    if (waiting) return [`${name} waits for a message`];
    if (threadId === undefined) return this.#wrongFor(session);
    if (history.threads.get(threadId)?.deleted) return [`${name} shows a deleted conversation`];
    const { generation, revision } = history.latest(threadId);
    const checkpoint = viewOf(session)?.checkpoint;
    if (!checkpoint) return [`${name} is not online${suffix}`];
    if (checkpoint.historyGeneration !== generation || checkpoint.projectionRevision !== revision)
      return [`${name} is behind the history${suffix}`];
    return this.#wrongFor(session);
  }

  #wrongFor(session: ClientSession): string[] {
    const { deletions } = this.input;
    const wrong =
      compareList(this.scene, session, deletions) ??
      findDeletedView(this.scene, session, deletions);
    if (this.#stage !== "live" && wrong) return [`${session.name} ${wrong}`];
    return [];
  }

  #isAnswered(text: string): boolean {
    const turn = this.scene.history
      .latest(this.#threadId!)
      .turns.find(({ messages }) => [...messages.values()].includes(`user: ${text}`));
    const { isAnswer = (answer: string) => answer.includes(`for ${text}.`) } = this.input;
    return turn?.state === "complete" && isAnswer(turn.answer, text);
  }

  probe(): void {
    this.#stage = "probed";
    const { scene, input } = this;
    const session = scene.live.find(({ name }) => name === "tab-1")!;
    const { generation } = session;
    const send = async (): Promise<void> => {
      const outcome = await input.workload.actions.send(session, "ask-probe", "prompt");
      if (outcome === "accepted") return;
      if (outcome !== REWINDING)
        return scene.simulation.defect(`The last prompt is ${String(outcome)}`);
      const { promise, resolve } = Promise.withResolvers<void>();
      generation.after("sends ask-probe again", RESEND_MS, resolve);
      await promise;
      return send();
    };
    scene.act(session, "sends ask-probe", send);
  }
}
