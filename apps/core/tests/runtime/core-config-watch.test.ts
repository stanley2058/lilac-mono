import { describe, expect, it, spyOn } from "bun:test";
import { createLogger } from "@stanley2058/lilac-utils";

import {
  createCoreConfigValidationLog,
  handleCoreConfigWatchEvent,
  type CoreConfigWatchState,
} from "../../src/runtime/core-config-watch";

function createLoggerStub() {
  return createLogger({
    module: "core-config-watch-test",
  });
}

function createState(lastContent = "before"): CoreConfigWatchState {
  return { lastContent };
}

describe("handleCoreConfigWatchEvent", () => {
  it("updates cached content and schedules validation on change", async () => {
    const scheduled: string[] = [];
    const state = createState("before");

    await handleCoreConfigWatchEvent({
      configPath: "/data/core-config.yaml",
      configFileName: "core-config.yaml",
      eventType: "change",
      filename: "core-config.yaml",
      state,
      logger: createLoggerStub(),
      scheduleValidation: (reason) => {
        scheduled.push(reason);
      },
      readFile: async () => "after",
    });

    expect(state.lastContent).toBe("after");
    expect(scheduled).toEqual(["watch"]);
  });

  it("swallows ENOENT during atomic save and schedules validation", async () => {
    const scheduled: string[] = [];
    const state = createState("before");

    await handleCoreConfigWatchEvent({
      configPath: "/data/core-config.yaml",
      configFileName: "core-config.yaml",
      eventType: "rename",
      filename: "core-config.yaml",
      state,
      logger: createLoggerStub(),
      scheduleValidation: (reason) => {
        scheduled.push(reason);
      },
      readFile: async () => {
        const error = new Error("missing") as Error & { code?: string };
        error.code = "ENOENT";
        throw error;
      },
    });

    expect(state.lastContent).toBe("before");
    expect(scheduled).toEqual(["watch"]);
  });

  it("logs why the config could not be read", async () => {
    const logger = createLoggerStub();
    const warning = spyOn(logger, "warn").mockImplementation(() => {});

    await handleCoreConfigWatchEvent({
      configPath: "/data/core-config.yaml",
      configFileName: "core-config.yaml",
      eventType: "change",
      filename: "core-config.yaml",
      state: createState(),
      logger,
      scheduleValidation: () => {},
      readFile: async () => {
        throw new Error("EACCES: permission denied");
      },
    });

    expect(warning.mock.calls[0]?.[1]).toMatchObject({
      errorMessage: "EACCES: permission denied",
    });
  });
});

describe("createCoreConfigValidationLog", () => {
  it("logs each distinct reason once until the config is valid again", async () => {
    const logger = createLoggerStub();
    const warning = spyOn(logger, "warn").mockImplementation(() => {});
    const info = spyOn(logger, "info").mockImplementation(() => {});
    const log = createCoreConfigValidationLog({
      configPath: () => "/data/core-config.yaml",
      logger,
      readParserVersion: async () => "unknown",
    });
    const reasons = ["YAML Parse error", "YAML Parse error", "Unsupported version: 99"];

    for (const reason of reasons) await log.failed("watch", new Error(reason));
    log.succeeded("watch", 3);
    log.succeeded("watch", 3);
    await log.failed("watch", new Error("Unsupported version: 99"));

    expect(warning.mock.calls.map(([, context]) => Object(context).error)).toEqual([
      "YAML Parse error",
      "Unsupported version: 99",
      "Unsupported version: 99",
    ]);
    expect(info.mock.calls.map(([message]) => message)).toEqual([
      "core-config hot-reload validation recovered",
      "core-config hot-reload validation succeeded",
    ]);
  });
});
