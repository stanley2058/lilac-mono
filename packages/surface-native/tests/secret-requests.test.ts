import { Database } from "bun:sqlite";
import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replayReplySchema, type SecretField } from "@stanley2058/lilac-client-protocol";
import { requestedSecretsDir } from "@stanley2058/lilac-execution/requested-secrets";
import { NativeStore } from "@stanley2058/lilac-native-store/store";
import { NativeSecretRequests } from "../src/secret-requests";

const cleanups: Array<() => void> = [];
afterEach(() => {
  jest.useRealTimers();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const secret = "hunter2-very-private";
const save = { kind: "save", values: { secret } } as const;
const single: SecretField[] = [{ name: "secret", label: "npm token", secret: true }];
const decline = { kind: "decline" } as const;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "native-secrets-"));
  const db = new Database(join(dir, "native.db"));
  const store = new NativeStore(db);
  store.initialize().unwrap();
  for (const [id, role] of [
    ["owner", "owner"],
    ["alice", "participant"],
  ] as const)
    store.upsertUser({ id, providerId: id, displayName: id, role, toolMode: "full" }).unwrap();
  const thread = store.createThread("alice", { commandId: "create" }).unwrap();
  const receipt = store
    .acceptInput("alice", {
      threadId: thread.id,
      commandId: "send",
      historyGeneration: 0,
      mode: "prompt",
      text: "Publish it",
      attachmentIds: [],
      skillIds: [],
    })
    .unwrap();
  const input = store.getInput(receipt.inputId).unwrap();
  store.settleInput(input.id, "admitted").unwrap();
  store.setActiveRun(thread.id, 0, input.requestId).unwrap();
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  const secrets = new NativeSecretRequests(store, dir);
  const cards = () => {
    return store
      .getTurnMessages(input.turnId!)
      .unwrap()
      .flatMap((message) => message.parts)
      .flatMap((part) => (part.type === "data-secret-request" ? [part.data] : []));
  };
  const ask = (signal?: AbortSignal, fields = single, userId = "alice") => {
    const outcome = secrets.request({
      threadId: thread.id,
      requestId: input.requestId,
      userId,
      content: { label: "npm token", reason: "Publish the package.", fields },
      ...(signal ? { signal } : {}),
    });
    const card = cards().at(-1);
    if (!card) throw new Error("Missing card");
    return { outcome, card, target: { threadId: thread.id, messageId: card.secretRequestId } };
  };
  const files = () => {
    const directory = requestedSecretsDir(dir);
    return existsSync(directory) ? readdirSync(directory) : [];
  };
  /** Every transaction is refused as busy, also one that only reads. */
  const refuse = () => {
    db.run("PRAGMA busy_timeout = 0");
    const other = new Database(join(dir, "native.db"));
    other.run("BEGIN IMMEDIATE");
    return () => other.close();
  };
  return { dir, db, store, thread, input, secrets, ask, cards, files, refuse };
}

describe("native secret requests", () => {
  test("a saved value reaches the tool as a file and never enters the thread", async () => {
    const f = fixture();
    const { outcome, target } = f.ask();
    expect(f.store.getThread("alice", f.thread.id).unwrap().waitingOn).toBe("input");
    expect(f.store.getThread("owner", f.thread.id).unwrap().waitingOn).toBeUndefined();

    (await f.secrets.answer("alice", { ...target, answer: save })).unwrap();
    const result = (await outcome).unwrap();
    if (result.status !== "saved") throw new Error("Expected a saved secret");
    expect(readFileSync(result.files.secret!, "utf8")).toBe(secret);

    expect(f.cards().map((card) => card.view.state)).toEqual(["saved"]);
    expect(f.store.getThread("alice", f.thread.id).unwrap().waitingOn).toBeUndefined();
    const replay = f.store.sync("alice", f.thread.id).unwrap();
    expect(replayReplySchema.safeParse(replay).success).toBe(true);
    f.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(readFileSync(join(f.dir, "native.db")).includes(secret)).toBe(false);
  });

  test("a login returns one file per field and needs every field", async () => {
    const f = fixture();
    const { outcome, target } = f.ask(undefined, [
      { name: "username", label: "Username", secret: false },
      { name: "password", label: "Password", secret: true },
    ]);
    const incomplete: Record<string, string>[] = [
      { password: secret },
      { username: "stanza", password: secret, extra: "value" },
    ];
    for (const values of incomplete) {
      const refused = await f.secrets.answer("alice", {
        ...target,
        answer: { kind: "save", values },
      });
      expect(refused.isErr() && refused.error).toMatchObject({ code: "invalid" });
    }
    expect(f.files()).toEqual([]);

    const values = { username: "stanza\tdev", password: secret };
    (await f.secrets.answer("alice", { ...target, answer: { kind: "save", values } })).unwrap();
    const result = (await outcome).unwrap();
    if (result.status !== "saved") throw new Error("Expected saved values");
    expect(readFileSync(result.files.username!, "utf8")).toBe("stanza\tdev");
    expect(readFileSync(result.files.password!, "utf8")).toBe(secret);
  });

  test("declining stores no file", async () => {
    const f = fixture();
    const { outcome, target } = f.ask();
    (await f.secrets.answer("alice", { ...target, answer: decline })).unwrap();
    expect((await outcome).unwrap()).toEqual({ status: "declined" });
    expect(f.cards().map((card) => card.view.state)).toEqual(["declined"]);
    expect(f.files()).toEqual([]);
  });

  test("only the respondent can answer, and only once", async () => {
    const f = fixture();
    const { outcome, target } = f.ask();
    const refused = await f.secrets.answer("owner", { ...target, answer: save });
    expect(refused.isErr() && refused.error).toMatchObject({ code: "forbidden" });
    expect(f.files()).toEqual([]);

    const answers = await Promise.all([
      f.secrets.answer("alice", { ...target, answer: save }),
      f.secrets.answer("alice", { ...target, answer: save }),
    ]);
    expect(answers.filter((answer) => answer.isOk())).toHaveLength(1);
    expect((await outcome).unwrap().status).toBe("saved");
    expect(f.files()).toHaveLength(1);
  });

  test("a value that redaction cannot recognize is refused", async () => {
    const f = fixture();
    const { target } = f.ask();
    const refused = await f.secrets.answer("alice", {
      ...target,
      answer: { kind: "save", values: { secret: `${secret}\t` } },
    });
    expect(refused.isErr() && refused.error).toMatchObject({
      code: "invalid",
      message: "npm token can't contain tabs or other control characters",
    });
    expect(f.files()).toEqual([]);
    expect(f.cards().map((card) => card.view.state)).toEqual(["pending"]);
  });

  test("a failed write leaves the request open for another attempt", async () => {
    const f = fixture();
    const { outcome, target } = f.ask();
    writeFileSync(requestedSecretsDir(f.dir), "");
    expect((await f.secrets.answer("alice", { ...target, answer: save })).isErr()).toBe(true);
    expect(f.cards().map((card) => card.view.state)).toEqual(["pending"]);

    rmSync(requestedSecretsDir(f.dir));
    (await f.secrets.answer("alice", { ...target, answer: save })).unwrap();
    expect((await outcome).unwrap().status).toBe("saved");
  });

  test("a request expires after ten minutes", async () => {
    jest.useFakeTimers({ now: 0 });
    const f = fixture();
    const { outcome, target } = f.ask();
    jest.advanceTimersByTime(10 * 60 * 1000);
    expect((await outcome).unwrap()).toEqual({ status: "expired" });
    expect(f.cards().map((card) => card.view.state)).toEqual(["expired"]);
    expect((await f.secrets.answer("alice", { ...target, answer: save })).isErr()).toBe(true);
    expect(f.files()).toEqual([]);
  });

  test("stopping the run cancels the request", async () => {
    const f = fixture();
    const controller = new AbortController();
    const { outcome } = f.ask(controller.signal);
    controller.abort();
    expect((await outcome).unwrap()).toEqual({ status: "cancelled" });
    expect(f.cards().map((card) => card.view.state)).toEqual(["cancelled"]);
  });

  describe("when the store refuses its transactions", () => {
    const states = (f: ReturnType<typeof fixture>) => f.cards().map((card) => card.view.state);

    test("a cancelled run goes on at once, and its card closes later", async () => {
      jest.useFakeTimers({ now: 0 });
      const f = fixture();
      const controller = new AbortController();
      const { outcome, target } = f.ask(controller.signal);
      const accept = f.refuse();
      controller.abort();
      expect((await outcome).unwrap()).toEqual({ status: "cancelled" });
      jest.advanceTimersByTime(60_000);
      accept();
      expect(states(f)).toEqual(["pending"]);
      expect((await f.secrets.answer("alice", { ...target, answer: save })).isErr()).toBe(true);

      jest.advanceTimersByTime(5_000);
      expect(states(f)).toEqual(["cancelled"]);
      expect(f.files()).toEqual([]);
    });

    test("a request whose time is up stays open until the store takes that", async () => {
      jest.useFakeTimers({ now: 0 });
      const f = fixture();
      const { outcome } = f.ask();
      const accept = f.refuse();
      jest.advanceTimersByTime(10 * 60_000);
      jest.advanceTimersByTime(60_000);
      accept();
      expect(states(f)).toEqual(["pending"]);

      jest.advanceTimersByTime(5_000);
      expect((await outcome).unwrap()).toEqual({ status: "expired" });
      expect(states(f)).toEqual(["expired"]);
    });

    test("the respondent can still answer a request whose end it has refused", async () => {
      jest.useFakeTimers({ now: 0 });
      const f = fixture();
      const { outcome, target } = f.ask();
      const accept = f.refuse();
      jest.advanceTimersByTime(10 * 60_000);
      accept();
      (await f.secrets.answer("alice", { ...target, answer: save })).unwrap();
      expect((await outcome).unwrap().status).toBe("saved");
      jest.advanceTimersByTime(60_000);
      expect(states(f)).toEqual(["saved"]);
    });

    test("a refused answer leaves no file and keeps the request open", async () => {
      const f = fixture();
      const { outcome, target } = f.ask();
      const settle = f.store.settleSecretRequest.bind(f.store);
      let written = 0;
      spyOn(f.store, "settleSecretRequest").mockImplementationOnce((...args) => {
        written = f.files().length;
        const accept = f.refuse();
        const refused = settle(...args);
        accept();
        return refused;
      });
      expect((await f.secrets.answer("alice", { ...target, answer: save })).isErr()).toBe(true);
      expect(written).toBe(1);
      expect(f.files()).toEqual([]);
      expect(states(f)).toEqual(["pending"]);

      (await f.secrets.answer("alice", { ...target, answer: save })).unwrap();
      expect((await outcome).unwrap().status).toBe("saved");
      expect(f.files()).toHaveLength(1);
    });

    test("an answer on its way to a cancelled run leaves no file", async () => {
      jest.useFakeTimers({ now: 0 });
      const f = fixture();
      const controller = new AbortController();
      const { outcome, target } = f.ask(controller.signal);
      const answering = f.secrets.answer("alice", { ...target, answer: save });
      // The answer has passed its checks then, and waits for its file.
      for (let index = 0; index < 50; index += 1) await Promise.resolve();
      const accept = f.refuse();
      controller.abort();
      accept();
      expect((await answering).isErr()).toBe(true);
      expect((await outcome).unwrap()).toEqual({ status: "cancelled" });
      expect(f.files()).toEqual([]);
      jest.advanceTimersByTime(5_000);
      expect(states(f)).toEqual(["cancelled"]);
    });

    test("a stop leaves the card to the next start", async () => {
      jest.useFakeTimers({ now: 0 });
      const f = fixture();
      const controller = new AbortController();
      const { outcome } = f.ask(controller.signal);
      const accept = f.refuse();
      controller.abort();
      expect((await outcome).unwrap()).toEqual({ status: "cancelled" });
      f.secrets.stop();
      accept();
      jest.advanceTimersByTime(60_000);
      expect(states(f)).toEqual(["pending"]);
      f.store.closeAbandonedPrompts().unwrap();
      expect(states(f)).toEqual(["cancelled"]);
    });
  });

  test("a stopped run accepts no answer before the tool call is cancelled", async () => {
    const f = fixture();
    const controller = new AbortController();
    const { outcome, target } = f.ask(controller.signal);
    f.store.cancelRun("alice", f.thread.id).unwrap();
    for (const answer of [save, decline])
      expect((await f.secrets.answer("alice", { ...target, answer })).isErr()).toBe(true);
    expect(f.files()).toEqual([]);
    controller.abort();
    expect((await outcome).unwrap()).toEqual({ status: "cancelled" });
    expect(f.cards().map((card) => card.view)).toEqual([{ state: "cancelled" }]);
  });

  test("a request closes after its respondent loses edit access", async () => {
    const f = fixture();
    f.store
      .upsertUser({
        id: "bob",
        providerId: "bob",
        displayName: "bob",
        role: "participant",
        toolMode: "full",
      })
      .unwrap();
    const grant = (mode: "edit" | "read") =>
      f.db.run(
        "INSERT OR REPLACE INTO native_grants (thread_id,user_id,grant_mode) VALUES (?,?,?)",
        [f.thread.id, "bob", mode],
      );
    grant("edit");
    const controller = new AbortController();
    const { outcome } = f.ask(controller.signal, single, "bob");
    grant("read");
    controller.abort();
    expect((await outcome).unwrap()).toEqual({ status: "cancelled" });
    expect(f.cards().map((card) => card.view.state)).toEqual(["cancelled"]);
  });

  test("a field named like an object member still has to be filled in", async () => {
    const f = fixture();
    const { target } = f.ask(undefined, [{ name: "constructor", label: "Builder", secret: true }]);
    const refused = await f.secrets.answer("alice", {
      ...target,
      answer: { kind: "save", values: { other: secret } },
    });
    expect(refused.isErr() && refused.error).toMatchObject({ code: "invalid" });
    expect(f.files()).toEqual([]);
  });

  test("a restart cancels the request the previous process was waiting on", () => {
    const f = fixture();
    const controller = new AbortController();
    f.ask(controller.signal);
    f.store.closeAbandonedPrompts().unwrap();
    expect(f.cards().map((card) => card.view.state)).toEqual(["cancelled"]);
    controller.abort();
  });
});
