import { expect, test } from "bun:test";
import { RecordedChooser } from "./engine/decisions";
import { Simulation } from "./engine/simulation";
import type { AuthoritativeHistory, HistoryTurn } from "./models/native-history";
import type { AnswerSource, WrittenAnswer } from "./models/native-ledger";
import { hasUnreadOutput } from "./models/native-output";
import { SimulatedRedis } from "./models/redis";
import { MessageFate } from "./scenarios/client/fate";
import { UserRecord } from "./scenarios/client/record";

/** A message whose run has ended and has published two pieces of output. Core has read none of them yet. */
function world(state: WrittenAnswer["state"]) {
  const limits = { events: 100, eventsPerInstant: 100, virtualMs: 60_000 };
  const simulation = new Simulation(new RecordedChooser({}), limits);
  const redis = new SimulatedRedis(simulation);
  const send = (...command: [string, ...string[]]): void =>
    redis.receive({ name: "test" }, [command], () => undefined);
  const output = redis.streamKey("evt.native.output");
  const publish = (requestId: string): void =>
    send("XADD", output, "*", "data", JSON.stringify({ json: { requestId } }));
  send("XGROUP", "CREATE", output, "surface", "0", "MKSTREAM");
  publish("request-1");
  publish("request-1");

  const record = new UserRecord(() => 0, undefined);
  const { user } = record.sends("ask-1", "command-1", "prompt");
  const input = {
    id: "input-1",
    commandId: "command-1",
    requestId: "request-1",
    threadId: "thread-1",
    turnId: "turn-1",
    messageId: "message-1",
    mode: "prompt",
    text: "ask-1",
    authorId: user,
    state: "admitted",
  };
  const turns: HistoryTurn[] = [];
  const history = {
    inputs: [input],
    threads: new Map(),
    discardings: [],
    thread: () => ({ deleted: false }),
    latest: () => ({ turns }),
  } as unknown as AuthoritativeHistory;
  const written = { state, text: "whole answer", versions: ["whole", "whole answer"] };
  const answers = { started: [], written: () => written } as unknown as AnswerSource;
  const fate = new MessageFate(simulation, history, record, answers, undefined, (requestId) =>
    hasUnreadOutput(redis, requestId),
  );
  return {
    fate,
    publish,
    shows(shown: string, answer: string) {
      const messages = new Map([["message-1", "user: ask-1"]]);
      const authors = new Map([["message-1", user]]);
      turns[0] = {
        id: "turn-1",
        position: 0,
        state: shown,
        messages,
        authors,
        answer,
        activities: [],
        files: [],
      };
      fate.check();
    },
    read: () =>
      send("XREADGROUP", "GROUP", "surface", "core", "COUNT", "1", "STREAMS", output, ">"),
    acknowledge() {
      for (const { id } of redis.streams.get("evt.native.output")!)
        send("XACK", output, "surface", String(id));
      fate.checkWaiting();
    },
  };
}

for (const [state, shown] of [
  ["failed", "failed"],
  ["completed", "complete"],
] as const)
  test(`an answer that is ${shown} may lack text only until Core has read its output`, () => {
    const whole = world(state);
    whole.shows(shown, "whole");
    expect(whole.fate.waiting).toHaveLength(1);
    whole.read();
    whole.read();
    whole.shows(shown, "whole answer");
    whole.acknowledge();
    expect(whole.fate.waiting).toEqual([]);

    const short = world(state);
    short.shows(shown, "whole");
    short.read();
    short.read();
    short.fate.checkWaiting();
    expect(short.fate.waiting).toHaveLength(1);
    short.publish("request-2");
    expect(() => short.acknowledge()).toThrow(
      `the answer to ask-1 is "whole", but the agent wrote "whole answer"`,
    );
  });
