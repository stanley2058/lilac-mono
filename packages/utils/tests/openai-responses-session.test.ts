import { describe, expect, it } from "bun:test";
import { Panic, Result } from "better-result";

import { createResponsesConnectionPool } from "../openai-responses-connection-pool";
import {
  ResponsesContinuation,
  type ResponsesContinuationPolicy,
  type ResponsesContinuationRequest,
} from "../openai-responses-continuation";

describe("ResponsesContinuation policies", () => {
  const cacheFirst = { reasonOrder: "cache-first", conversations: "ignored" } as const;
  const requestFirst = { reasonOrder: "request-first", conversations: "respected" } as const;

  function reason(
    policy: ResponsesContinuationPolicy,
    request: ResponsesContinuationRequest,
    cached: "empty" | "stored" | "invalidated",
  ) {
    const continuation = new ResponsesContinuation(policy);
    if (cached !== "empty")
      continuation.store({
        request: { input: ["a"] },
        responseId: "response-1",
        replayInput: ["b"],
        needsClientFollowUp: false,
        turnState: null,
      });
    if (cached === "invalidated") continuation.useConnection(1);
    return continuation.prepare(request).optimizationReason;
  }

  it.each([
    [{ previous_response_id: "x", input: ["a"] }, "empty", "existing_previous_response_id"],
    [{ input: "text" }, "empty", "missing_input"],
    [{ input: ["other"] }, "invalidated", "no_continuation_state"],
    [{ input: ["a", "b", "c"], conversation: "x" }, "stored", "existing_conversation"],
  ] as const)("request-first reports %j with an %s cache as %s", (request, cached, expected) => {
    expect(reason(requestFirst, request, cached)).toBe(expected);
  });

  it.each([
    [{ previous_response_id: "x", input: ["a"] }, "empty", "no_continuation_state"],
    [{ input: "text" }, "stored", "missing_input"],
    [{ input: ["other"] }, "invalidated", "not_prefix_extension"],
    [{ input: ["a", "b", "c"], conversation: "x" }, "stored", "request_shape_changed"],
  ] as const)("cache-first reports %j with an %s cache as %s", (request, cached, expected) => {
    expect(reason(cacheFirst, request, cached)).toBe(expected);
  });
});

describe("createResponsesConnectionPool", () => {
  type Connection = { readonly id: number; open: boolean };

  function harness(afterClose: "refuse" | "reopen", retireDefect?: Panic) {
    const opened: Connection[] = [];
    const pool = createResponsesConnectionPool<Connection, string>({
      idleTimeoutMs: 1_000,
      afterClose,
      openedAfterAbort: "lease",
      isOpen: (connection) => connection.open,
      retire(connection) {
        connection.open = false;
        if (retireDefect) throw retireDefect;
      },
      unavailable: () => "unavailable",
      scheduleIdleClose: () => () => {},
    });
    const acquire = (key = "a") =>
      pool.acquire({
        key,
        async open() {
          const connection = { id: opened.length, open: true };
          opened.push(connection);
          return Result.ok(connection);
        },
      });
    return { pool, acquire, opened };
  }

  it("refuses or reopens after close as its owner chose", async () => {
    const refusing = harness("refuse");
    await refusing.acquire();
    refusing.pool.close();
    expect(refusing.opened[0]!.open).toBe(false);
    expect((await refusing.acquire()).isErr()).toBe(true);

    const reopening = harness("reopen");
    const old = (await reopening.acquire()).unwrap();
    reopening.pool.close();
    const next = (await reopening.acquire()).unwrap();
    expect(next.pooled).toBe(true);
    old.release({ reusable: true });
    expect((await reopening.acquire()).unwrap().pooled).toBe(false);
    next.release({ reusable: true });
    expect((await reopening.acquire()).unwrap()).toMatchObject({
      connectionId: next.connectionId,
      reused: true,
    });
  });

  it("leases a connection that opened after close() for one use only", async () => {
    const { pool, acquire, opened } = harness("reopen");
    const pending = acquire();
    pool.close();
    const late = (await pending).unwrap();
    expect(late.pooled).toBe(false);
    expect((await acquire()).unwrap().pooled).toBe(true);
    late.release({ reusable: true });
    expect(opened.map((connection) => connection.open)).toEqual([false, true]);
  });

  it("frees the reusable slot when closing the replaced connection panics", async () => {
    const defect = new Panic({ message: "close defect" });
    const { acquire } = harness("reopen", defect);
    (await acquire("a")).unwrap().release({ reusable: true });
    await expect(acquire("b")).rejects.toBe(defect);
    expect((await acquire("b")).unwrap().pooled).toBe(true);
  });
});
