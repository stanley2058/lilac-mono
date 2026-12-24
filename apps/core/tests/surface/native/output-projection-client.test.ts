import { expect, test } from "bun:test";

import { displayMessageSchema } from "@stanley2058/lilac-client-protocol";
import { nativeOutputProjectionStateSchema } from "@stanley2058/lilac-native-store/output-projection-codec";
import { projectNativeOutput } from "@stanley2058/lilac-surface-native/output-projection";

import { NativeThreadStore } from "../../../../../packages/client/src/thread-store";
import {
  event,
  outputText,
  slot,
  text,
} from "../../../../../packages/surface-native/tests/helpers/native-output";

function clientProjectionFixture() {
  const initial = slot();
  const client = new NativeThreadStore();
  let revision = 0;
  const checkpoint = (rev: number) => ({
    protocolVersion: 1 as const,
    historyGeneration: 0,
    projectionRevision: rev,
    cursor: `n_thread_0_${rev}`,
  });
  client.replay({ kind: "window", checkpoint: checkpoint(revision), slots: [initial] });
  const apply = (next: ReturnType<typeof projectNativeOutput>) => {
    revision += 1;
    expect(client.update({ checkpoint: checkpoint(revision), changes: next.changes })).toBe(
      "applied",
    );
    return next;
  };
  return { initial, client, apply };
}

test("coalesces paragraph chunks into bounded text parts via append-text", () => {
  const { initial, client, apply } = clientProjectionFixture();
  let projection: ReturnType<typeof projectNativeOutput>["projection"] = {
    version: 1,
    messages: [],
  };
  let curSlot = initial;
  const expectedChunks: string[] = [];
  let appendTextCount = 0;

  for (let i = 0; i < 150; i++) {
    const chunk = `Paragraph ${String(i).padStart(3, "0")} ${"x".repeat(84)}\n\n`;
    expectedChunks.push(chunk);
    const next = apply(
      projectNativeOutput(curSlot, event(text(1, chunk), "attempt", i + 1), projection),
    );
    curSlot = next.slot;
    projection = next.projection;
    appendTextCount += next.changes.filter((change) => change.kind === "append-text").length;
  }

  const message = curSlot.messages[1];
  expect(message).toBeDefined();
  expect(message!.parts).toHaveLength(2);
  expect(appendTextCount).toBeGreaterThan(140);
  expect(displayMessageSchema.safeParse(message).success).toBe(true);
  for (const part of message!.parts) {
    expect(part.type).toBe("text");
    if (part.type !== "text") continue;
    expect(part.text.length).toBeLessThanOrEqual(8_192);
    expect(part.text.isWellFormed()).toBe(true);
  }
  expect(outputText(curSlot)).toBe(`Hello${expectedChunks.join("")}`);
  expect(client.get("slot")).toEqual(curSlot);
  expect(nativeOutputProjectionStateSchema.parse(projection)).toEqual(projection);
  expect(JSON.stringify(projection)).not.toContain("Paragraph 000");
});

test("checkpoint rollback trims coalesced parts, truncates overflow parts, and supports pre-upgrade provenance", () => {
  const { initial, client, apply } = clientProjectionFixture();

  const first = apply(projectNativeOutput(initial, event(text(1, "a".repeat(4_000)), "a", 1)));
  // Pre-upgrade stored provenance records have no `segments` field.
  const preUpgradeProjection = nativeOutputProjectionStateSchema.parse(first.projection);
  expect(preUpgradeProjection.messages[0]?.parts[0]).toEqual({
    kind: "text",
    partIndex: 0,
    createdOrdinal: 1,
  });

  const second = apply(
    projectNativeOutput(
      first.slot,
      event(text(1, "b".repeat(2_000)), "a", 2),
      preUpgradeProjection,
    ),
  );
  const third = apply(
    projectNativeOutput(second.slot, event(text(1, "c".repeat(4_000)), "a", 3), second.projection),
  );
  expect(third.slot.messages[1]?.parts).toHaveLength(2);
  expect(client.get("slot")).toEqual(third.slot);

  const rolledToTwo = apply(
    projectNativeOutput(
      third.slot,
      event({ type: "reset", previousAttemptId: "a", retainThroughOrdinal: 2 }, "b", 3),
      third.projection,
    ),
  );
  expect(rolledToTwo.slot.messages[1]?.parts).toEqual([
    { type: "text", text: "a".repeat(4_000) + "b".repeat(2_000) },
  ]);
  expect(rolledToTwo.changes.map((change) => change.kind)).toContain("truncate-parts");
  expect(rolledToTwo.changes.map((change) => change.kind)).toContain("set-part");
  expect(client.get("slot")).toEqual(rolledToTwo.slot);

  const rolledToOne = apply(
    projectNativeOutput(
      rolledToTwo.slot,
      event({ type: "reset", previousAttemptId: "b", retainThroughOrdinal: 1 }, "c", 2),
      rolledToTwo.projection,
    ),
  );
  expect(rolledToOne.slot.messages[1]?.parts).toEqual([{ type: "text", text: "a".repeat(4_000) }]);
  expect(rolledToOne.projection.messages[0]?.parts[0]).toEqual({
    kind: "text",
    partIndex: 0,
    createdOrdinal: 1,
  });
  expect(client.get("slot")).toEqual(rolledToOne.slot);

  const recovered = apply(
    projectNativeOutput(
      rolledToOne.slot,
      event(text(1, "d".repeat(500)), "a", 2),
      rolledToOne.projection,
    ),
  );
  expect(recovered.slot.messages[1]?.parts).toEqual([
    { type: "text", text: "a".repeat(4_000) + "d".repeat(500) },
  ]);
  const rolledAgain = apply(
    projectNativeOutput(
      recovered.slot,
      event({ type: "reset", previousAttemptId: "a", retainThroughOrdinal: 1 }, "d", 2),
      recovered.projection,
    ),
  );
  expect(rolledAgain.slot.messages[1]?.parts).toEqual([{ type: "text", text: "a".repeat(4_000) }]);
  expect(client.get("slot")).toEqual(rolledAgain.slot);
});

test("checkpoint rollback removes out-of-order higher-ordinal segments without corrupting retained text", () => {
  const { initial, client, apply } = clientProjectionFixture();
  const first = apply(projectNativeOutput(initial, event(text(1, "keep"), "a", 1)));
  const outOfOrder = apply(
    projectNativeOutput(
      first.slot,
      event({ ...text(1, "💥"), incomplete: true }, "a", 3),
      first.projection,
    ),
  );
  const delayed = apply(
    projectNativeOutput(outOfOrder.slot, event(text(1, "!"), "a", 2), outOfOrder.projection),
  );
  const rolled = apply(
    projectNativeOutput(
      delayed.slot,
      event({ type: "reset", previousAttemptId: "a", retainThroughOrdinal: 2 }, "b", 3),
      delayed.projection,
    ),
  );
  expect(rolled.slot.messages[1]?.parts).toEqual([{ type: "text", text: "keep!" }]);
  expect(rolled.slot.messages[1]?.metadata?.incomplete).toBe(false);
  expect(client.get("slot")).toEqual(rolled.slot);

  // Also covers a part whose first arriving event had a higher ordinal than a later append.
  const createdHigh = projectNativeOutput(
    slot(),
    event({ ...text(1, "💥"), incomplete: true }, "a", 3),
  );
  const appendedLow = projectNativeOutput(
    createdHigh.slot,
    event(text(1, "!"), "a", 2),
    createdHigh.projection,
  );
  const rolledCreatedHigh = projectNativeOutput(
    appendedLow.slot,
    event({ type: "reset", previousAttemptId: "a", retainThroughOrdinal: 2 }, "b", 3),
    appendedLow.projection,
  );
  expect(rolledCreatedHigh.slot.messages[1]?.parts).toEqual([{ type: "text", text: "!" }]);
  expect(rolledCreatedHigh.slot.messages[1]?.metadata?.incomplete).toBe(false);
});
