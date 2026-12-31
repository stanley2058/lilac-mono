import { expect, spyOn, test } from "bun:test";
import { Result } from "better-result";
import { fixture } from "./execution-fixture";

type DeliveryState = "missing" | "owned" | "completed" | "failed" | "cancelled" | "abandoned";

function deliveries() {
  const states = new Map<string, DeliveryState>();
  const f = fixture(undefined, false, (id) => Result.ok(states.get(id) ?? "missing"));
  const deliveryOf = (inputId: string) => f.store.getInput(inputId).unwrap().deliveryId;
  return {
    ...f,
    states,
    deliveryOf,
    set: (inputId: string, state: DeliveryState) => states.set(deliveryOf(inputId), state),
    kick: async () => (await f.execution.kick(f.thread.id)).unwrap(),
    sentTo: (inputId: string) =>
      f.published.filter(
        ({ data }) => data.requestDeliveryId === f.store.getInput(inputId).unwrap().deliveryId,
      ).length,
  };
}

test("a clock that was set back hides no earlier turn", async () => {
  const f = deliveries();
  for (const [text, at] of [
    ["first", 9_000],
    ["second", 1_000],
  ] as const) {
    f.setNow(at);
    f.submit(text);
    await f.kick();
    await f.finish({ answer: `answer to ${text}`, turnRow: true });
  }
  f.setNow(1_100);
  f.submit("third");
  await f.kick();
  expect(JSON.stringify(f.sent())).toContain("answer to first");
  f.close();
});
