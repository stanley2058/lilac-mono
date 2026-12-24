import { describe, expect, test } from "bun:test";
import {
  OUTLINE_PAGE_TURNS,
  outlinePreviewsSchema,
  threadOutlineSchema,
} from "@stanley2058/lilac-client-protocol";
import { outlineStore as setup } from "./helpers/outline-store";

const GAP_MS = 2 * 60 * 60_000;

describe("thread outline", () => {
  test("pages stay bounded and name the cursor for earlier turns", () => {
    const { store, turn } = setup();
    const thread = store.createThread("owner", { commandId: "long" }).unwrap();
    const total = OUTLINE_PAGE_TURNS + 20;
    for (let index = 0; index < total; index++)
      turn(thread.id, index, `Question ${index}`, 1_000_000_000_000 + index * 60_000);
    const latest = store.outline("owner", thread.id, { dmContextGapMs: GAP_MS }).unwrap();
    expect(threadOutlineSchema.safeParse(latest).success).toBe(true);
    expect(latest.positions).toHaveLength(OUTLINE_PAGE_TURNS);
    expect(latest.positions[0]).toBe(20);
    expect(latest.positions.at(-1)).toBe(total - 1);
    expect(latest.windows).toBeUndefined();
    expect(latest.earlierBefore).toBe(20);
    const earlier = store
      .outline("owner", thread.id, { dmContextGapMs: GAP_MS, beforePosition: 20 })
      .unwrap();
    expect(earlier.positions).toEqual(Array.from({ length: 20 }, (_, index) => index));
    expect(earlier.earlierBefore).toBeUndefined();
  });

  test("a DM outline groups turns into context windows with the agent's gap rule", () => {
    const { store, turn, setNow } = setup();
    const dm = store.ensureDirectThread("owner").unwrap();
    const start = 1_000_000_000_000;
    turn(dm.id, 0, "Morning", start);
    turn(dm.id, 1, "Follow up", start + 10 * 60_000);
    turn(dm.id, 2, "Evening", start + 10 * 60_000 + GAP_MS + 60_000);
    const outline = store.outline("owner", dm.id, { dmContextGapMs: GAP_MS }).unwrap();
    expect(outline.windows?.map((window) => [window.firstPosition, window.endPosition])).toEqual([
      [0, 2],
      [2, 3],
    ]);
    setNow(start + 10 * 60_000 + GAP_MS + 120_000);
    const session = store
      .selectSessionWindow(dm.id, { gapMs: GAP_MS, at: start + 10 * 60_000 + GAP_MS + 120_000 })
      .unwrap();
    expect(session.firstPosition).toBe(outline.windows?.at(-1)?.firstPosition ?? null);
  });

  test("previews return the asking line and final answer for the requested turns", () => {
    const { store, turn } = setup();
    const thread = store.createThread("owner", { commandId: "previews" }).unwrap();
    for (let index = 0; index < 3; index++)
      turn(thread.id, index, `Look at [the doc](https://example.com/${index})\n\nplease`, index);
    const previews = store
      .outlinePreviews("owner", { threadId: thread.id, historyGeneration: 0, positions: [2, 0] })
      .unwrap();
    expect(outlinePreviewsSchema.shape.previews.safeParse(previews).success).toBe(true);
    expect(previews).toEqual([
      { position: 0, user: "Look at the doc please", reply: "Answer 0" },
      { position: 2, user: "Look at the doc please", reply: "Answer 2" },
    ]);
    expect(
      store
        .outlinePreviews("owner", { threadId: thread.id, historyGeneration: 1, positions: [0] })
        .isErr(),
    ).toBe(true);
  });

  test("a jump keeps its target when the lead-in turn fills the byte budget", () => {
    const { store, turn } = setup();
    const thread = store.createThread("owner", { commandId: "large" }).unwrap();
    for (let index = 0; index < 12; index++) {
      const turnId = turn(thread.id, index, `Question ${index}`, index);
      store
        .appendMessage(thread.id, 0, turnId, {
          id: `large_${index}`,
          role: "assistant",
          parts: Array.from({ length: 3 }, () => ({
            type: "text" as const,
            text: "x".repeat(50_000),
          })),
        })
        .unwrap();
    }
    const reply = store.sync("owner", thread.id).unwrap();
    const range = reply.kind === "window" ? reply.slots[0] : undefined;
    if (range?.kind !== "deferred") throw new Error("Expected older history to be deferred");
    const jump = store
      .hydrate("owner", {
        threadId: thread.id,
        historyGeneration: reply.checkpoint.historyGeneration,
        projectionRevision: reply.checkpoint.projectionRevision,
        slotId: range.slotId,
        aroundPosition: 4,
      })
      .unwrap();
    expect(
      jump.slots.map((slot) =>
        slot.kind === "ready" ? slot.position : `${slot.position}-${slot.endPosition}`,
      ),
    ).toEqual(["0-4", 4, `5-${range.endPosition}`]);
  });
});
