import type { SurfaceOutputPart } from "@stanley2058/lilac-surface-contracts/adapter";
import type { AnswerMessages } from "@stanley2058/lilac-surface-contracts/answer-messages";
import type { AdapterEvent } from "@stanley2058/lilac-surface-contracts/events";
import type { MsgRef } from "@stanley2058/lilac-surface-contracts/types";
import type { DecisionValue, Domain } from "../engine/decisions";
import { SimulatedProcess } from "../engine/process";
import type { Scenario, World } from "../engine/run-case";
import type { Generation } from "../engine/simulation";
import {
  BOT,
  chatConfig,
  createChatAdapter,
  SimulatedChat,
  type ChatOutput,
  type ConnectedChat,
} from "../models/chat";
import { isPreview, isUnfinished, textOf } from "../models/discord/view";
import { loadCoreProduction } from "../production";

const MINUTE_MS = 60_000;
const CHANNEL = "channel-1";
const GAPS: Domain = [0, 200, 3_000, 20_000];
/** Around the ticks of a preview (250 ms) and the time after which the default shows one. */
const PAUSES: Domain = [0, 10, 300, 5_000, 95_000];
/** Up to three parts of the final text, which Discord limits to 2,000 characters each. */
const WORDS: Domain = [5, 200, 700, 1_500];
const ACTS: Domain = ["none", "cancel", "delete-output", "delete-question", "edit-question"];
const ACT_DELAYS: Domain = [0, 100, 2_000, 95_000];
const PARTS = 4;
/** As in relay-answer.ts and subscribe-from-bus.ts. */
const LATE_WRITES_MS = 75_000;
const RECHECK_MS = 5_000;
const OUTAGE_ATTEMPTS = 10;
const SIMPLEST = { output: "default", messages: 1, chat: "steady" };

type Answer = {
  readonly id: string;
  readonly words: number;
  state: "asked" | "running" | "finished" | "cancelled" | "failed";
  /** What a new life of Core knows of the output, as the answer store does. */
  messages: AnswerMessages;
  cancel: (() => void) | undefined;
  /** Retries must repeat the same prefix, also when a new life of Core finishes the cancellation. */
  cancelledAfter: number | undefined;
  /** A user has deleted a message that was the answer, and not a preview of it. */
  isDamaged: boolean;
  /** The user has all of it, and not only in a preview. */
  isShown: boolean;
  writers: Set<Generation>;
};

/** What the bot answers. The order of its words shows whether all of it arrived, and once. */
function wordsOf({ id, words }: Answer): readonly string[] {
  return Array.from({ length: words }, (_, index) => `${id}.${index + 1}`);
}

function partsOf(answer: Answer): readonly SurfaceOutputPart[] {
  const words = wordsOf(answer);
  const size = Math.ceil(words.length / PARTS);
  return Array.from({ length: PARTS }, (_, index) => ({
    type: "text.delta",
    delta: words
      .slice(index * size, (index + 1) * size)
      .map((word, at) => (at % 20 === 19 ? `${word}\n\n` : `${word} `))
      .join(""),
  }));
}

/**
 * The Discord side of Core alone: the adapter, its output stream and its stores, against the simulated Discord. In
 * the place of the router, the model and the relay is a program that answers each message with a known text and, as
 * the relay does, goes on with the messages of an interrupted answer, and comes back until all of them are right.
 */
export const chatScenario: Scenario = {
  name: "chat",
  share: 1,
  limits: { events: 60_000, eventsPerInstant: 5_000, virtualMs: 60 * MINUTE_MS },
  recoveryMs: 10 * MINUTE_MS,
  rates: {
    crash: [0, 0, 0.002, 0.01],
    pause: [0, 0, 0.002],
    net: [0, 0.02, 0.1],
    gateway: [0, 0.05, 0.2],
    send: [0, 0.02, 0.1],
    reply: [0, 0.02, 0.1],
    late: [0, 0, 0.01],
    order: [0, 0.1],
    unsent: [0, 0.5],
    gap: [0.7],
    words: [0.5],
    part: [0, 0.3, 0.6],
    act: [0, 0.5],
    when: [0.7],
  },
  parameters(random) {
    const pick = <T>(...values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
    return {
      output: pick("default", "preview", "inline"),
      messages: pick(1, 2, 3),
      chat: pick("steady", "steady", "outages"),
    };
  },
  exhaustive: ["preview", "inline"].map((output) => ({ ...SIMPLEST, output })),
  simpler: (parameters) =>
    Object.entries(SIMPLEST)
      .filter(([name, value]) => parameters[name] !== value)
      .map(([name, value]) => ({ ...parameters, [name]: value })),
  async create({ simulation, production, parameters, directory }): Promise<World> {
    const modules = await loadCoreProduction(production);
    const isSteady = parameters.chat === "steady";
    const chat = new SimulatedChat(simulation, {
      channels: 1,
      direct: false,
      outages: !isSteady,
      output: parameters.output as ChatOutput,
    });
    const config = modules.config.parseCoreConfigV2ToUniversal({
      agent: {},
      surface: { discord: chatConfig(chat, directory) },
    });
    const session = { platform: "discord", channelId: chat.server.idOf(CHANNEL) } as const;
    const answers = new Map<string, Answer>();
    /** How often each life of Core has heard of a message, by the names of both. */
    const heard = new Map<string, number>();
    const writing = new Map<Generation, Promise<void>>();
    const total = Number(parameters.messages);
    let sent = 0;
    let ready: Generation | undefined;
    let isProbing = false;
    let hasChanged = false;
    chat.server.onChange(() => {
      hasChanged = true;
    });
    let seenDeleted = 0;

    const refOf = (id: string): MsgRef => ({ ...session, messageId: chat.server.idOf(id) });
    const violation = (invariant: string, operation: string, detail: string): never =>
      simulation.violation({ invariant, operation, detail });

    const requireText = (answer: Answer): void => {
      if (answer.isDamaged) return;
      const wanted = wordsOf(answer);
      const text = chat.answerTo(answer.id).parts.map(textOf).join("\n");
      const shown = text.match(/message-\d+\.\d+/gu) ?? [];
      if (shown.join(" ") === wanted.join(" ")) return;
      violation(
        "answer-is-whole",
        String(parameters.output),
        `${answer.id} has ${wanted.length} words, and the user sees ${shown.length}: ${text.slice(0, 200)}`,
      );
    };
    const isShown = (answer: Answer): boolean => {
      const { parts } = chat.answerTo(answer.id);
      const complete = parts.filter((part) => !isPreview(part) && !isUnfinished(part));
      const shown = new Set(
        complete
          .map(textOf)
          .join("\n")
          .match(/message-\d+\.\d+/gu),
      );
      return wordsOf(answer).every((word) => shown.has(word));
    };
    /** Core deletes a message of a whole answer only when the chat has a whole answer without it. */
    const requireKept = (): void => {
      if (!hasChanged) return;
      hasChanged = false;
      const deleted = chat.rest.deleted.slice(seenDeleted);
      seenDeleted += deleted.length;
      for (const answer of answers.values()) {
        const wasShown = answer.isShown;
        answer.isShown = isShown(answer);
        if (deleted.length === 0 || !wasShown || answer.isShown) continue;
        if (answer.isDamaged || answer.cancelledAfter !== undefined) continue;
        violation(
          "core-keeps-the-answer",
          String(parameters.output),
          `Core has deleted ${deleted.join(", ")}, and with it the last whole answer to ${answer.id}`,
        );
      }
    };
    const requireTidy = (answer: Answer, end: string): void => {
      const left = chat.leftoversFor(answer.id);
      if (left.length === 0) return;
      violation(
        "ended-output-is-tidy",
        end,
        `${answer.id} is ${answer.state}, but these messages promise more: ${left.join(", ")}`,
      );
    };

    /** Writes the answer once, and tells how that ended. A repetition brings its messages to the known end. */
    const writeOnce = async (
      generation: Generation,
      { adapter }: ConnectedChat,
      answer: Answer,
      isRepetition: boolean,
    ): Promise<"finished" | "cancelled" | "failed"> => {
      const cancelled = Promise.withResolvers<"cancelled">();
      let partCount = 0;
      answer.cancel = () => {
        answer.cancelledAfter ??= partCount;
        cancelled.resolve("cancelled");
      };
      const started = await adapter.startOutput(session, {
        replyTo: refOf(answer.id),
        requestId: `discord:${session.channelId}:${refOf(answer.id).messageId}`,
        messages: answer.messages,
        withoutPreview: isRepetition,
      });
      if (started.isErr()) throw started.error;
      const output = started.value;
      const cancel = async (): Promise<"cancelled"> => {
        const aborted = await output.abort("cancel");
        if (isSteady && aborted.isErr()) violation("steady-write", "cancel", aborted.error.message);
        return "cancelled";
      };
      for (const [index, part] of partsOf(answer).entries()) {
        const key = `part:${generation.id}/${answer.id}/${index + 1}`;
        if (answer.cancelledAfter === index) return await cancel();
        if (!isRepetition && answer.cancelledAfter === undefined) {
          const wait = Bun.sleep(Number(simulation.choose(key, PAUSES)));
          if ((await Promise.race([wait, cancelled.promise])) === "cancelled")
            return await cancel();
        }
        partCount += 1;
        const pushed = await output.push(part);
        if (pushed.isErr()) violation("push-does-not-fail", part.type, pushed.error.message);
      }
      if (answer.cancelledAfter !== undefined) return await cancel();
      const finished = await output.finish();
      if (finished.isOk()) return "finished";
      if (isSteady) violation("steady-write", "finish", finished.error.message);
      await output.abort("failed");
      return "failed";
    };
    const write = async (
      generation: Generation,
      connected: ConnectedChat,
      answer: Answer,
    ): Promise<void> => {
      answer.state = "running";
      answer.writers.add(generation);
      const isTakenOver = answer.messages.list().length > 0;
      const lateWritesUntil = isTakenOver ? simulation.now + LATE_WRITES_MS : 0;
      let attempt = 0;
      let end: "finished" | "cancelled" | "failed";
      let recheckMs: number | null;
      // A steady chat must settle by the scenario recovery deadline, even after many timeouts.
      do {
        answer.messages = new modules.answers.AnswerMessages(answer.messages.list());
        end = await writeOnce(generation, connected, answer, attempt > 0);
        if (lateWritesUntil > simulation.now)
          answer.messages.recheckIn(lateWritesUntil - simulation.now);
        recheckMs = answer.messages.recheckDelayMs();
        attempt += 1;
        if (recheckMs !== null) await Bun.sleep(Math.max(recheckMs, RECHECK_MS));
      } while (recheckMs !== null && (isSteady || attempt < OUTAGE_ATTEMPTS));
      answer.state = end;
      if (end === "finished") requireText(answer);
      if (recheckMs === null) return requireTidy(answer, end);
    };

    const hear = (generation: Generation, connected: ConnectedChat, event: AdapterEvent): void => {
      if (event.type === "adapter.request.cancel") {
        const answer = answers.get(chat.named(event.requestId).split(":").at(-1)!);
        if (!answer) return;
        answer.cancel?.();
        answer.cancelledAfter ??= 0;
        return;
      }
      if (event.type !== "adapter.message.created") return;
      const id = chat.named(event.message.ref.messageId);
      const answer = answers.get(id);
      if (!answer) return;
      const times = 1 + (heard.get(`${generation.id} ${id}`) ?? 0);
      heard.set(`${generation.id} ${id}`, times);
      if (times > 1) violation("message-is-heard-once", event.type, `${id} came ${times} times`);
      if (times === 1) begin(generation, connected, answer);
    };
    /** One after the other, as Core does in a channel. */
    const begin = (generation: Generation, connected: ConnectedChat, answer: Answer): void => {
      const previous = writing.get(generation) ?? Promise.resolve();
      const written = previous.then(() => write(generation, connected, answer));
      writing.set(generation, written);
      generation.task(`answer(${answer.id})`, () => written);
    };

    const boot = (generation: Generation): void =>
      generation.task("startup", async () => {
        const connected = createChatAdapter({
          generation,
          chat,
          core: modules,
          config,
          directory,
          fatal: (error) => simulation.defect(`${error.message}: ${String(error.cause)}`),
        });
        await connected.startIndexer();
        await connected.adapter.subscribe((event) => hear(generation, connected, event));
        await connected.adapter.connect();
        ready = generation;
        generation.note("ready");
        for (const answer of answers.values()) {
          if (answer.state === "running") begin(generation, connected, answer);
        }
      });
    const process = new SimulatedProcess(simulation, "core", boot);
    process.startAfter(0);

    const act = (answer: Answer, what: DecisionValue): void => {
      const { id } = answer;
      if (what === "delete-question") return chat.delete(id);
      if (what === "edit-question") return chat.edit(id, `@${BOT} ${id} again`);
      const shown = chat.repliesTo(id);
      if (what === "cancel") {
        const button = shown.findLast(({ cancels }) => cancels);
        if (button) chat.pressCancel(button.id);
        return;
      }
      const last = shown.at(-1);
      if (!last) return;
      answer.isDamaged ||= parameters.output === "inline" || last.complete;
      chat.delete(last.id);
    };
    const send = (index: number): void => {
      const id = `message-${index}`;
      simulation.schedule({
        id: `user writes ${id}`,
        at: simulation.now + Number(simulation.choose(`gap:${id}`, GAPS)),
        owner: undefined,
        run() {
          sent += 1;
          const answer: Answer = {
            id,
            words: Number(simulation.choose(`words:${id}`, WORDS)),
            state: "asked",
            messages: new modules.answers.AnswerMessages(),
            cancel: undefined,
            cancelledAfter: undefined,
            isDamaged: false,
            isShown: false,
            writers: new Set(),
          };
          answers.set(id, answer);
          chat.write({ channel: CHANNEL, id, text: `@${BOT} ${id}` });
          const what = simulation.choose(`act:${id}`, ACTS);
          if (what !== "none") {
            simulation.schedule({
              id: `user ${what} ${id}`,
              at: simulation.now + Number(simulation.choose(`when:${id}`, ACT_DELAYS)),
              owner: undefined,
              run: () => act(answer, what),
            });
          }
          if (index < total) send(index + 1);
        },
      });
    };
    send(1);

    /** Discord told a Core of it that is gone, or none. Then nobody has to answer. */
    const isLost = ({ id, state }: Answer): boolean =>
      state === "asked" && !chat.gateway.toldOf(id)?.alive;

    return {
      processes: [process],
      get submitted() {
        return sent >= total;
      },
      check: requireKept,
      afterFaults() {},
      outstanding() {
        const { generation } = process;
        if (!generation || ready !== generation) return ["core is not ready"];
        if (!chat.gateway.isHeardBy(generation)) return ["core has no session"];
        const waiting = chat.gateway.onTheWayTo(generation).map((id) => `${id} is on its way`);
        for (const answer of answers.values()) {
          const { id, state } = answer;
          if (state === "running" || (state === "asked" && !isLost(answer)))
            waiting.push(`${id} is ${state}`);
        }
        if (isProbing && !answers.has(`message-${total + 1}`)) waiting.push("the last message");
        return waiting;
      },
      probe() {
        isProbing = true;
        send(total + 1);
      },
      close() {},
    };
  },
};
