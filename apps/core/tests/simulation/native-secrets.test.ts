import { expect, setDefaultTimeout, test } from "bun:test";
import { RecordedChooser, type Decisions } from "./engine/decisions";
import { runCase } from "./engine/run-case";
import { loadProduction } from "./production";
import { scenarioNamed } from "./scenarios";

setDefaultTimeout(30_000);

const production = await loadProduction();
const scenario = scenarioNamed("native");
const CARD = "ask-1/tool-1/2";
const ASKS: Decisions = { "tool:ask-1/tool-1": "asks-and-uses" };
const SAVES = `tab-1#1 saves Secret of ${CARD}`;
const COMPLETED = "ask-1 uses the tool 1 times ended: completed";
const CANCELLED = "ask-1 uses the tool 1 times ended: cancelled";
/** What the traces of these cases have to say, without the rest. */
const TOLD =
  /^(?:ask-1 uses|(?:tab-\d|guest)#\d (?:saves|declines|takes back|stops|archives|deletes)|core#\d (?:crashes|request_secret|bash)|the card of)/u;
const says = (status: string) => `core#1 request_secret ${CARD} gives ${status}`;
const ends = (state: string) => `the card of Secret of ${CARD} is ${state}`;
const SAVED = [SAVES, says("saved"), ends("saved"), `${SAVES}: accepted`];
const USED = `core#1 bash ask-1/tool-1/3 gives`;

type Story = {
  readonly what: string;
  readonly decisions: Decisions;
  readonly history: readonly string[];
};

/** Keeps of a result only what it says of the request. */
function brief(line: string): string {
  const text = line.replace(/^\d+ /u, "").trim();
  const [head, result] = text.split(/(?<= gives) /u);
  if (result === undefined) return text.replace(/(?<= fails) .*$/u, "").trim();
  const status = /"status":"(?<status>\w+)"/u.exec(result)?.groups?.status;
  return status ? `${head} ${status}` : head!;
}

// Each of these cases also passes the checks of `scenarios/native/secret-*.ts`.
test.each<Story>([
  {
    what: "a command uses what the user has saved",
    decisions: ASKS,
    history: [...SAVED, USED, COMPLETED],
  },
  {
    what: "the user declines",
    decisions: { ...ASKS, [`secret:${CARD}`]: "declines" },
    history: [
      `tab-1#1 declines Secret of ${CARD}`,
      says("declined"),
      ends("declined"),
      `tab-1#1 declines Secret of ${CARD}: accepted`,
      COMPLETED,
    ],
  },
  {
    what: "a request expires, and an answer is late",
    decisions: { ...ASKS, [`secret-wait:${CARD}`]: 600_000 },
    history: [says("expired"), ends("expired"), SAVES, `${SAVES}: refused: CONFLICT`, COMPLETED],
  },
  {
    what: "a login needs every field",
    decisions: {
      "tool:ask-1/tool-1": "asks-for-a-login",
      [`secret:${CARD}`]: "leaves a field empty",
    },
    history: [
      `${SAVES} in part`,
      `${SAVES} in part: refused: INVALID_INPUT`,
      ...SAVED,
      USED,
      "core#1 bash ask-1/tool-1/4 gives",
      COMPLETED,
    ],
  },
  {
    what: "only one of two tabs is taken",
    decisions: { ...ASKS, [`secret:${CARD}`]: "saves in two tabs" },
    history: [
      SAVES,
      `tab-2#1 saves Secret of ${CARD}`,
      ...SAVED.slice(1),
      `tab-2#1 saves Secret of ${CARD}: refused: CONFLICT`,
      USED,
      COMPLETED,
    ],
  },
  {
    what: "the other tab is taken while the value of the first is on its way to the disk",
    decisions: {
      ...ASKS,
      [`secret:${CARD}`]: "saves in two tabs",
      "new-file:core#1!fs.writeFile": 700,
    },
    history: [
      SAVES,
      `tab-2#1 saves Secret of ${CARD}`,
      says("saved"),
      ends("saved"),
      `tab-2#1 saves Secret of ${CARD}: accepted`,
      USED,
      COMPLETED,
      `${SAVES}: refused: CONFLICT`,
    ],
  },
  {
    what: "another member cannot answer",
    decisions: { ...ASKS, [`secret-guest:${CARD}`]: "saves" },
    history: [
      `guest#1 saves Secret of ${CARD}`,
      `guest#1 saves Secret of ${CARD}: refused: FORBIDDEN`,
      ...SAVED,
      USED,
      COMPLETED,
    ],
  },
  {
    what: "a rewind takes the request back",
    decisions: { ...ASKS, [`secret:${CARD}`]: "rewinds" },
    history: [
      `tab-1#1 takes back what has led to Secret of ${CARD}`,
      CANCELLED,
      `tab-1#1 takes back what has led to Secret of ${CARD}: done`,
    ],
  },
  {
    what: "an archived conversation still takes the answer",
    decisions: { ...ASKS, [`regret:${CARD}`]: "archives", [`quit:${CARD}`]: 0 },
    history: [
      "tab-1#1 archives conversation 1",
      "tab-1#1 archives conversation 1: done",
      ...SAVED,
      USED,
      COMPLETED,
    ],
  },
  {
    what: "a deleted conversation has no request",
    decisions: { ...ASKS, [`regret:${CARD}`]: "deletes", [`quit:${CARD}`]: 0 },
    history: ["tab-1#1 deletes conversation 1", "tab-1#1 deletes conversation 1: done"],
  },
  {
    what: "the agent cannot read the file without a command",
    decisions: { "tool:ask-1/tool-1": "asks-and-reads" },
    history: [...SAVED, COMPLETED],
  },
])("$what", async ({ decisions, history }) => {
  expect(await play(decisions)).toEqual([...history]);
});

test("a stop ends the request, and the agent can ask again", async () => {
  const stops = { [`regret:${CARD}`]: "stops", [`quit:${CARD}`]: 0 };
  const told = await play({ ...ASKS, ...stops });
  expect(told).toContain(CANCELLED);
  expect(told).not.toContain(says("saved"));
});

test.each([
  ["while it waits", "core#1/interval(500)~3", false],
  ["after the answer", "core#1>model.request~3 executed", true],
])("a crash %s interrupts the request, and the agent asks again", async (_, event, isSaved) => {
  const told = await play({ ...ASKS, [`crash:core@${event}`]: 1_000 });
  expect(told.includes(says("saved"))).toBe(isSaved);
  expect(told).toContain(ends(isSaved ? "saved" : "cancelled"));
  expect(told).toContain(`core#2 request_secret ${CARD} fails`);
  expect(told.filter((line) => /^core#2 request_secret .* gives saved$/u.test(line))).toHaveLength(
    1,
  );
  expect(told.at(-1)).toBe(COMPLETED);
});

// `a-secret-file-ends-in-time` compares the directory with what may be there.
test.each(["an hour", "two hours", "a day", "too long for a command"])(
  "%s passes after the answer",
  async (age) => {
    const told = await play({ ...ASKS, "age:1": age });
    expect(told).toEqual([...SAVED, USED, COMPLETED]);
  },
);

async function play(decisions: Decisions): Promise<readonly string[]> {
  const parameters = { ...scenario.exhaustive[0]!, extra: "secrets" };
  const chooser = new RecordedChooser(decisions);
  const run = await runCase({ scenario, production, parameters, chooser, sharedHost: true });
  expect(run.outcome).toEqual({ kind: "passed" });
  expect(Object.keys(decisions).filter((key) => !(key in run.decisions))).toEqual([]);
  return run.trace.map(brief).filter((line) => TOLD.test(line));
}
