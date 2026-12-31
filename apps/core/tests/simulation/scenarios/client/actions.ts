import type { NativeInput } from "@stanley2058/lilac-client-protocol";
import type { Domain } from "../../engine/decisions";
import { running } from "../../engine/globals";
import type { ClientSession } from "../../models/native-client";
import { fileName } from "../../models/native-files";
import { readyTurns, unread } from "./checks";
import { viewOf, type Scene } from "./scene";

const PATIENCE_MS = 3_000;
const ATTEMPTS = 20;
/** After so many refusals the user gives the message up. */
const REFUSALS = 2;
const TYPING: Domain = [0, 300, 1_000, 5_000];
const AGAIN: Domain = ["now", "later"];
const COUNTS: Domain = [1, 2];
/** So often a user tries to open a file, or to upload one that failed. */
const FILE_ATTEMPTS = 5;
/** The page with the conversation is gone. */
const SIGNED_OUT = "signed out";

/** What a user does on a page, with the calls that the page makes for it. */
export class Actions {
  constructor(private readonly scene: Scene) {}

  /** Writes a text into the field and leaves it there. */
  async write(session: ClientSession, name: string, threadId = session.threadId!): Promise<void> {
    if (this.scene.files) await this.field(session, threadId);
    if (session.page) this.type(session, threadId, name);
  }

  /** Writes a message into the field of the page and sends it a moment later. */
  async writeAndSend(
    session: ClientSession,
    name: string,
    mode: NativeInput["mode"],
  ): Promise<unknown> {
    const { threadId, page } = session;
    if (!page) return this.send(session, name, mode);
    if (!threadId) return "no conversation";
    await this.write(session, name, threadId);
    const delay = Number(this.scene.simulation.choose(`typing:${name}`, TYPING));
    if (delay > 0) await this.#wait(session, "reads the text again", delay);
    return this.#submit(session, threadId, name, mode);
  }

  /** Adds files to what is in the field, or to a new text. */
  async attach(session: ClientSession, name: string): Promise<string> {
    const { threadId, page } = session;
    if (!threadId || !page) return "no conversation";
    const { text } = await this.field(session, threadId);
    if (session.page !== page) return SIGNED_OUT;
    if (text) this.scene.record.writes(session.generation, threadId, text);
    else this.type(session, threadId, name);
    for (const file of this.#files(name, COUNTS))
      if (!page.files.add(threadId, file)) return "not connected";
    return "attached";
  }

  /** What the page finds in the field of a conversation. */
  async field(session: ClientSession, threadId: string): Promise<{ readonly text: string }> {
    const field = await session.page!.draft(threadId);
    this.scene.files?.finds(threadId, field);
    return field;
  }

  /** Takes the last file out of the field, or the one that the user means. */
  async detach(session: ClientSession, threadId = session.threadId, key?: string): Promise<string> {
    const { page } = session;
    if (!threadId || !page) return "no conversation";
    const { text } = await this.field(session, threadId);
    if (session.page !== page) return SIGNED_OUT;
    if (text) this.scene.record.writes(session.generation, threadId, text);
    const last = page.files.of(threadId).findLast((file) => !key || file.key === key);
    if (!last) return "no file";
    page.files.remove(threadId, last.key);
    return `without ${fileName(last)}`;
  }

  /** Opens one of the files that the page shows. */
  async look(session: ClientSession, id: string): Promise<string> {
    for (let attempt = 0; attempt < FILE_ATTEMPTS; attempt += 1) {
      if (await this.scene.files!.open(session, id)) return "seen";
      await this.#wait(session, "opens the file again", PATIENCE_MS);
    }
    return "not seen";
  }

  #files(name: string, counts: Domain): File[] {
    const count = Number(this.scene.simulation.choose(`files:${name}`, counts));
    return Array.from({ length: count }, (_, index) =>
      this.scene.files!.make(`${name}-file-${index + 1}`),
    );
  }

  type(session: ClientSession, threadId: string, name: string): void {
    this.scene.record.writes(session.generation, threadId, name);
    session.page!.type(threadId, name);
  }

  /** Sends the text that the page finds in the field, such as one from before a reload. */
  async sendDraft(session: ClientSession): Promise<unknown> {
    const { threadId, page } = session;
    if (!threadId || !page) return "no conversation";
    const { text } = await this.field(session, threadId);
    if (!text) return "the field is empty";
    return this.#submit(session, threadId, text, "followup");
  }

  async #submit(
    session: ClientSession,
    threadId: string,
    name: string,
    mode: NativeInput["mode"],
  ): Promise<unknown> {
    const { page } = session;
    if (!page) return SIGNED_OUT;
    if (this.scene.record.named(name)) return "sent before";
    this.scene.record.writes(session.generation, threadId, name, true);
    const submit = () => page.submit(threadId, name, mode === "steer" ? "steer" : "followup");
    const refusal = await submit();
    if (refusal) {
      session.generation.note(`warns its user: ${refusal}`);
      page.files.removeMissing(threadId);
      await submit();
    }
    if (this.scene.simulation.choose(`again:${name}`, AGAIN) === "later") return "left as it is";
    return this.confirm(session, name);
  }

  /** Presses the button that sends again until the message is confirmed or refused. */
  async confirm(session: ClientSession, name: string): Promise<string> {
    const { page } = session;
    if (!page) return SIGNED_OUT;
    const find = () => page.unconfirmed.find(({ entry }) => entry.text === name);
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      if (session.page !== page) return SIGNED_OUT;
      const waiting = find();
      if (!waiting) return "confirmed";
      if (!waiting.isBusy) {
        const { entry } = waiting;
        if (waiting.isRefused && attempt >= REFUSALS) {
          this.scene.record.dropped.add(name);
          page.discard(waiting);
          return `refused: ${entry.error}`;
        }
        await page.retry(waiting);
      }
      if (find()) await this.#wait(session, "sends again", PATIENCE_MS);
    }
    return "not confirmed";
  }

  #wait({ generation }: ClientSession, what: string, delay: number): Promise<void> {
    return new Promise((resolve) => {
      generation.after(what, delay, resolve);
    });
  }

  /** Without the code of the page. */
  send(session: ClientSession, name: string, mode: NativeInput["mode"]): Promise<unknown> {
    const { threadId } = session;
    const checkpoint = viewOf(session)?.checkpoint;
    if (!threadId || !checkpoint) return Promise.resolve("not connected");
    return this.#send(session, name, threadId, checkpoint.historyGeneration, mode);
  }

  #send(
    session: ClientSession,
    name: string,
    threadId: string,
    historyGeneration: number,
    mode: NativeInput["mode"],
  ): Promise<string> {
    const input: NativeInput = {
      threadId,
      commandId: session.generation.uuid(),
      historyGeneration,
      text: name,
      mode,
      attachmentIds: [],
      skillIds: [],
    };
    const sent = this.scene.record.sends(name, input.commandId, mode, { user: session.user });
    return session.send(input, (outcome) => sent.outcomes.push(outcome));
  }

  /** A conversation begins with its first message. */
  async create(session: ClientSession, name: string): Promise<unknown> {
    if (session.page) {
      const files = this.scene.files ? this.#files(`${name}`, [0, 1, 2]) : [];
      await session.page.create(name, files);
      if (!session.page) return SIGNED_OUT;
      return this.confirm(session, name);
    }
    const commandId = session.generation.uuid();
    const title = `About ${name}`;
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const rpc = session.client?.rpc;
      const thread = await rpc?.threads.create({ commandId, title }).catch(() => undefined);
      if (!thread) {
        await this.#wait(session, "creates again", PATIENCE_MS);
        continue;
      }
      session.list?.upsert(thread);
      void session.open(thread.id);
      return this.#send(session, name, thread.id, 0, "prompt");
    }
    return "not created";
  }

  /** Signs out on this device, or on every one. */
  async signOut(session: ClientSession, everywhere: boolean): Promise<string> {
    const { signOuts, native } = this.scene;
    const { signIn, generation } = session;
    if (!everywhere) {
      await signIn!.logout();
      return SIGNED_OUT;
    }
    const end = signOuts!.begins(generation, signOuts!.names);
    if (signIn) await signIn.logoutEverywhere();
    else await native.signIn.http.logoutEverywhereHttp();
    end();
    return SIGNED_OUT;
  }

  /** Signs out another device of the same user. */
  async signOutDevice(session: ClientSession): Promise<string> {
    const { http } = this.scene.native.signIn;
    const devices = await http.readSignedInDevices();
    const other = devices.find(({ current }) => !current);
    if (!other) return "no other device";
    const { signOuts } = this.scene;
    const browser = signOuts!.browserWith(other);
    const end = signOuts!.begins(session.generation, browser ? [browser] : signOuts!.names);
    const outcome = await http.logoutDeviceHttp(other.id);
    end();
    return outcome.match({
      ok: () => `signed out ${browser}`,
      err: ({ message }) => message,
    });
  }

  /** The owner lets the other user into a conversation, or shuts it. */
  async share(
    session: ClientSession,
    threadId: string,
    role: "read" | "edit" | undefined,
  ): Promise<string> {
    const participants = session.client?.rpc?.participants;
    if (!participants) return "not connected";
    const target = { threadId, userId: this.scene.sharing!.guest };
    await (role ? participants.set({ ...target, role }) : participants.remove(target));
    return "done";
  }

  /** Loads the newest part of the conversation that this client does not show yet. */
  async read(session: ClientSession): Promise<unknown> {
    const slot = unread(viewOf(session)).at(-1);
    const { client, threadId } = session;
    if (!slot || !threadId) return "nothing to read";
    if (slot.kind === "ready") return client!.loadTurnPage(threadId, slot.slotId);
    return client!.hydrate(threadId, slot.slotId);
  }

  async stop(session: ClientSession): Promise<unknown> {
    const { threadId } = session;
    const view = viewOf(session);
    const rpc = session.client?.rpc;
    if (!rpc || !threadId || !view?.checkpoint) return "not connected";
    const { historyGeneration } = view.checkpoint;
    const runId = session.list?.threads.find(({ id }) => id === threadId)?.activeRunId;
    return this.scene.record.interrupts({ kind: "stop", threadId }, () =>
      rpc.runs.cancel({
        threadId,
        commandId: session.generation.uuid(),
        historyGeneration,
        ...(runId ? { runId } : {}),
      }),
    );
  }

  /** The page offers it only while no turn runs. */
  async rewind(session: ClientSession, target: number): Promise<unknown> {
    const { threadId } = session;
    const view = viewOf(session);
    const rpc = session.client?.rpc;
    const turns = readyTurns(view);
    const turn = turns.at(-target);
    if (!rpc || !threadId || !view?.checkpoint || !turn) return "nothing to rewind";
    if (session.isBusy(threadId)) return "a turn runs";
    const { historyGeneration, projectionRevision } = view.checkpoint;
    return this.scene.record.interrupts({ kind: "rewind", threadId, from: turn.position }, () =>
      rpc.threads.rewind({
        threadId,
        commandId: session.generation.uuid(),
        turnId: turn.turnId,
        historyGeneration,
        expectedRevision: projectionRevision,
      }),
    );
  }

  /** Takes the last message out of the queue that the page shows. */
  async unqueue(session: ClientSession): Promise<unknown> {
    const { threadId } = session;
    const rpc = session.client?.rpc;
    const checkpoint = viewOf(session)?.checkpoint;
    if (!rpc || !threadId || !checkpoint) return "not connected";
    const queued = (await rpc.runs.queue({ threadId })).items.at(-1);
    if (!queued) return "the queue is empty";
    return this.#remove(session, threadId, checkpoint.historyGeneration, queued.inputId);
  }

  /** The same for a conversation that the page does not show. */
  async remove(session: ClientSession, threadId: string, inputId: string): Promise<unknown> {
    const synced = await session.client?.rpc?.threads.sync({ threadId });
    if (!synced) return "not connected";
    return this.#remove(session, threadId, synced.checkpoint.historyGeneration, inputId);
  }

  #remove(
    session: ClientSession,
    threadId: string,
    historyGeneration: number,
    inputId: string,
  ): Promise<unknown> {
    const rpc = session.client?.rpc;
    if (!rpc) return Promise.resolve("not connected");
    return this.scene.record.interrupts({ kind: "removal", threadId, inputId }, () =>
      rpc.runs.removeQueued({
        threadId,
        commandId: session.generation.uuid(),
        historyGeneration,
        inputId,
      }),
    );
  }

  async change(
    session: ClientSession,
    threadId: string,
    change: { readonly title: string } | { readonly archived: boolean },
  ): Promise<unknown> {
    const rpc = session.client?.rpc;
    const shown = session.list?.threads.find(({ id }) => id === threadId);
    if (!rpc || !shown) return "not connected";
    const revision =
      session.threads().get(threadId)?.checkpoint?.projectionRevision ?? shown.revision;
    const changed = await rpc.threads.update({ threadId, expectedRevision: revision, ...change });
    session.list?.upsert(changed);
    return undefined;
  }

  /** Begins to write something, thinks better of it, and deletes the conversation. */
  async abandon(session: ClientSession, threadId: string, name: string): Promise<unknown> {
    if (session.page && session.threadId === threadId) {
      const delay = Number(this.scene.simulation.choose(`typing:${name}`, TYPING));
      if (delay > 0) {
        this.type(session, threadId, name);
        await this.#wait(session, "thinks better of it", delay);
      }
    }
    return this.delete(session, threadId);
  }

  async delete(session: ClientSession, threadId: string): Promise<unknown> {
    const rpc = session.client?.rpc;
    if (!rpc) return "not connected";
    const known = session.threads().get(threadId)?.checkpoint;
    const checkpoint = known ?? (await rpc.threads.sync({ threadId })).checkpoint;
    await this.scene.record.interrupts({ kind: "deletion", threadId }, () =>
      rpc.threads.delete({
        threadId,
        commandId: running.getStore()!.uuid(),
        historyGeneration: checkpoint.historyGeneration,
      }),
    );
    running.run(session.generation, () => session.list?.remove(threadId));
    return undefined;
  }
}
