import { expect, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { chatScenario } from "./scenarios/chat";

const production = await loadProduction();

async function play(output: string, decisions: Decisions) {
  const chooser = new RecordedChooser({ "gap:message-1": 200, ...decisions });
  const parameters = { output, messages: 1, chat: "steady" };
  const run = await runCase({
    scenario: chatScenario,
    production,
    parameters,
    chooser,
    sharedHost: true,
  });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
}

test("the chat driver repeats the same cancelled answer after a crash", async () => {
  await play("preview", {
    "words:message-1": 1500,
    "act:message-1": "cancel",
    "when:message-1": 100,
    "net:core#1>discord/create(channel-1)~5": "429",
    "crash:core@core#1<discord/create(channel-1)~12.response arrives": 100,
  });
});

test("a steady chat can need another check after ten timed out writes", async () => {
  const timeouts = Array.from({ length: 10 }, (_, index) => {
    const suffix = index === 0 ? "" : `~${index * 3 + 2}`;
    return [`reply:core#1<discord/edit(reply-1)${suffix}.response`, 30_001];
  });
  await play("inline", Object.fromEntries(timeouts));
});
