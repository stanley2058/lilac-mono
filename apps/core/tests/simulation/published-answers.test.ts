import { afterEach, describe, expect, it } from "bun:test";
import { RecordedChooser } from "./engine/decisions";
import { Simulation } from "./engine/simulation";
import { SimulatedChat } from "./models/chat";
import { SimulatedModel } from "./models/language-model";
import { SimulatedRedis } from "./models/redis";
import { missingOf } from "./scenarios/core/answers";
import { keepChecks } from "./scenarios/core/keep-checks";
import { leftovers } from "./scenarios/core/leftover-checks";
import { CoreState, latestOutput, type Request } from "./scenarios/core/state";

describe("published answers", () => {
  let state: CoreState;
  afterEach(() => state.close());

  function world() {
    const limits = { events: 100, eventsPerInstant: 100, virtualMs: 60_000 };
    const simulation = new Simulation(new RecordedChooser({}), limits);
    const redis = new SimulatedRedis(simulation);
    redis.keepJournal();
    const chat = new SimulatedChat(simulation, {
      channels: 1,
      direct: false,
      outages: false,
      output: "inline",
    });
    const model = new SimulatedModel(simulation, false);
    state = new CoreState(simulation, { channels: 1 }, chat, model, redis, "/there-is-no-database");
    return (requestId: string, finalText: string, run?: number) => {
      const topic = redis.streamKey(`out.req.${requestId}`);
      const data = JSON.stringify({ json: { finalText, run } });
      const headers = JSON.stringify({ json: { request_delivery_id: run ? "taker" : undefined } });
      const fields = [
        "type",
        "evt.agent.output.response.text",
        "data",
        data,
        "headers",
        headers,
        "ts",
        "1",
      ];
      redis.receive({ name: "test" }, [["XADD", topic, "*", ...fields]], () => undefined);
    };
  }

  it("requires the latest run even when an older run publishes last", () => {
    const publish = world();
    const done = {
      id: "taker",
      requestId: "request",
      inputs: ["channel-1/message-1"],
      outcome: { kind: "completed" },
    } as unknown as Request;
    publish(done.requestId, "new", 3);
    publish(done.requestId, "old", 2);
    state.chat.finishedFor = () => "new";
    expect(missingOf(state, done)).toBeUndefined();
    state.chat.finishedFor = () => "old";
    expect(missingOf(state, done)).toContain("has no complete answer");
  });

  it("keeps arrival order within a run and checks each delivery separately", () => {
    const finals = [
      { id: "other", run: 4, text: "different delivery", at: 1 },
      { id: "same", run: 3, text: "first", at: 2 },
      { id: "same", run: 3, text: "repeated", at: 3 },
      { id: "same", run: 2, text: "late", at: 4 },
    ];
    expect(latestOutput(finals, "same")?.text).toBe("repeated");
    expect(latestOutput(finals)?.text).toBe("different delivery");
    expect(latestOutput(finals, "missing")).toBeUndefined();
  });

  it("remembers an intake error published under its own ID before Redis rolled back", () => {
    const publish = world();
    const notice = "Error: I could not process your message.";
    publish("req:notice", notice);
    expect(state.outputsOf("req:notice").map(({ text }) => text)).toEqual([notice]);
    state.redis.restart("all", 100);
    expect(state.outputsOf("req:notice").map(({ text }) => text)).toEqual([notice]);
    expect(state.outputsOf("other")).toEqual([]);
  });

  const day = 24 * 60 * 60_000;
  const notice = "This answer could not be posted in full. Ask me to send it again.";

  function visible(delay?: number) {
    const publish = world();
    publish("request", "all", 1);
    if (delay !== undefined) {
      state.requests.set("taker", {
        requestId: "request",
        endedOn: state.simulation.wallNow,
        terminalAt: state.simulation.wallOf("core"),
        inputs: ["channel-1/message-1"],
      } as unknown as Request);
      if (delay > 0) state.simulation.suspend(delay);
    }
    const { chat } = state;
    const { server } = chat;
    const file = {
      name: "note.txt",
      url: "https://cdn.discordapp.com/attachments/note.txt",
      size: 8,
    };
    server.create(server.idOf("channel-1"), { content: "all" }, [file]);
    chat.assign("reply-1", "request");
    const check = keepChecks(state);
    check.check();
    return { server, id: server.idOf("reply-1"), check: () => check.check() };
  }

  it.each([day, day + 1, 40 * day])(
    "catches an old edit that replaces a finished message after %i ms",
    (ms) => {
      const { server, id, check } = visible();
      state.simulation.suspend(ms);
      check();
      server.edit(id, { content: "*Replying...*" });
      expect(check).toThrow(/reply-1.*after downtime/u);
    },
  );

  it("a delayed first reply cannot extend the repair deadline of its delivery", () => {
    const { server, id, check } = visible(60_000);
    state.simulation.suspend(day - 60_001);
    server.edit(id, { content: "all" });
    check();
    state.simulation.suspend(1);
    server.edit(id, { content: "*Replying...*" });
    expect(check).toThrow(/is unfinished again/u);
  });

  it("a Core clock jump ends the repair window even before a full day of world time", () => {
    const { server, id, check } = visible(60_000);
    state.simulation.suspend(day - 120_000);
    state.simulation.setClock("core", 59_999);
    server.edit(id, { content: "all plus more" });
    check();
    state.simulation.setClock("core", 1);
    server.edit(id, { content: "all" });
    expect(check).toThrow(/lost its text/u);
  });

  it("a delivery's repair deadline also protects a late reply from deletion", () => {
    const { server, id, check } = visible(60_000);
    server.create(server.idOf("channel-1"), { content: "all" }, []);
    state.chat.assign("reply-2", "request");
    state.simulation.suspend(day - 60_000);
    server.delete(id);
    state.chat.rest.deleted.push("reply-1");
    expect(check).toThrow(/was deleted/u);
  });

  it("checks files independently of text at the repair deadline", () => {
    const { server, id, check } = visible();
    state.simulation.suspend(day - 1);
    server.edit(id, { content: "all" });
    check();
    state.simulation.suspend(1);
    server.edit(id, { attachments: [] });
    expect(check).toThrow(/reply-1.*after downtime/u);
  });

  it("catches reassignment to another request after downtime", () => {
    const { check } = visible();
    state.simulation.suspend(day);
    state.chat.assign("reply-1", "other");
    expect(check).toThrow(/lost its reply link/u);
  });

  it("allows a user to delete the answer after downtime", () => {
    const { server, id, check } = visible();
    state.simulation.suspend(day);
    server.delete(id);
    check();
  });

  it("keeps even a notice without a delivery after downtime", () => {
    const { server, id, check } = visible();
    state.simulation.suspend(day);
    server.delete(id);
    state.chat.rest.deleted.push("reply-1");
    expect(check).toThrow(/was deleted/u);
  });

  it("catches a false loss claim even after the transcript expires", () => {
    const { server } = visible(0);
    state.simulation.suspend(40 * day);
    server.create(server.idOf("channel-1"), { content: notice }, []);
    expect(leftovers(state)).toContain("reply-2 is left over though the answer above it is whole");
  });

  function withIncompleteAnswer() {
    const { server } = visible(0);
    state.requests.set("other", {
      requestId: "other",
      endedOn: state.simulation.wallNow,
      terminalAt: state.simulation.wallOf("core"),
      inputs: ["channel-1/message-2"],
    } as unknown as Request);
    return server;
  }

  it("checks a loss notice against its own answer when another request is incomplete", () => {
    const server = withIncompleteAnswer();
    state.simulation.suspend(40 * day);
    server.create(server.idOf("channel-1"), { content: notice }, []);
    state.chat.assign("reply-2", "other");
    expect(leftovers(state)).toEqual([]);
    server.create(server.idOf("channel-1"), { content: notice }, []);
    state.chat.assign("reply-3", "request");
    const found = ["reply-3 is left over though the answer above it is whole"];
    expect(leftovers(state)).toEqual(found);
    state.unreadable = new Set(["other"]);
    expect(leftovers(state)).toEqual(found);
  });

  it("remembers which request sent a standalone notice after the stored link expires", () => {
    const server = withIncompleteAnswer();
    server.create(server.idOf("channel-1"), { content: notice }, []);
    expect(leftovers(state)).toEqual([]);
    state.records.read = <Row>(sql: string, id?: unknown) =>
      sql.includes("answer_messages") && id === server.idOf("reply-2")
        ? [{ requestId: "request" } as Row]
        : [];
    state.hasTranscriptOf = () => true;
    const found = ["reply-2 is left over though the answer above it is whole"];
    expect(leftovers(state)).toEqual(found);
    state.simulation.suspend(40 * day);
    state.records.read = () => [];
    state.hasTranscriptOf = () => false;
    expect(leftovers(state)).toEqual(found);
  });
});
