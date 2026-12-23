import { describe, expect, test } from "bun:test";
import { reportTo, type Finding } from "./audit";
import { check } from "./known";
import { HISTORY, growth } from "./ladder";

const CLOSED_BUS =
  "2026-12-23T17:21:51.123Z [ERROR] [core-main] Fatal process error during shutdown; exiting immediately { trigger: 'fatalReporter', error: 'Native output publication failed', causes: [] }";

describe("known stress failures", () => {
  test("a possible failure may be missing or stay within its limit", () => {
    check("index-while-active", []);
    check("index-while-active", [
      { verdict: "SHUTDOWN", detail: "SIGTERM took 6000 ms and exited with 0, 40 ms on the disk" },
      { verdict: "STALL", detail: "Core did not answer for 1642 ms" },
    ]);
    check("stop-while-busy", [
      {
        verdict: "SHUTDOWN",
        detail: `SIGTERM took 4711 ms and exited with 1: ${CLOSED_BUS}`,
      },
    ]);
    check("large-web-page", [
      { verdict: "MEMORY", detail: "RSS went from 550.15 MiB to 1231.07 MiB" },
    ]);
    check("wide-workflows", [
      { verdict: "BLEED", detail: "the canary took 9686 ms, at first 151 ms" },
    ]);
  });

  test.each([
    ["index-while-active", "SHUTDOWN", "SIGTERM took 900 ms and exited with 1, 0 ms on the disk"],
    [
      "index-while-active",
      "SHUTDOWN",
      "SIGTERM took 60000 ms and exited with null, 0 ms on the disk",
    ],
    ["index-while-active", "STALL", "Core did not answer for 5469 ms"],
    ["stop-while-busy", "SHUTDOWN", "SIGTERM took 900 ms and exited with 1: Shutdown failed"],
    ["stop-while-busy", "SHUTDOWN", `SIGTERM took 12000 ms and exited with 1: ${CLOSED_BUS}`],
    [
      "stop-while-busy",
      "SHUTDOWN",
      `SIGTERM took 900 ms and exited with 1: ${CLOSED_BUS.replace(" during shutdown; exiting immediately", "")}`,
    ],
    [
      "stop-while-busy",
      "SHUTDOWN",
      `SIGTERM took 900 ms and exited with 1: ${CLOSED_BUS} Shutdown failed`,
    ],
    [
      "stop-while-busy",
      "SHUTDOWN",
      `SIGTERM took 900 ms and exited with 1: ${CLOSED_BUS.replace("Native output publication failed", "Another error")}\n${CLOSED_BUS}`,
    ],
    ["index-while-active", "SHUTDOWN", `SIGTERM took 900 ms and exited with 1: ${CLOSED_BUS}`],
    ["stop-while-busy", "MEMORY", "RSS went from 401.48 MiB to 3395.12 MiB"],
    ["wide-workflows", "BLEED", 'the canary got ""'],
  ] as const)("%s does not cover another %s: %s", (id, verdict, detail) => {
    const findings: Finding[] = [];
    reportTo(findings)(verdict, detail);
    expect(() => check(id, findings)).toThrow();
  });
});

describe("growth of the work", () => {
  const MIB = 1024 * 1024;

  test("counts written bytes where the machine does not count instructions", () => {
    const work = (writtenBytes: number) => ({ instructions: null, writtenBytes });
    expect(growth("for a small turn", work(3 * MIB), work(3 * MIB), HISTORY)).toEqual([]);
    expect(growth("for a small turn", work(3 * MIB), work(6 * MIB), HISTORY)).toMatchObject([
      { verdict: "GROWTH" },
    ]);
  });

  test("counts instructions where it does", () => {
    const work = (instructions: number) => ({ instructions, writtenBytes: MIB });
    expect(growth("for a reply", work(5e9), work(10e9))).toEqual([]);
    expect(growth("for a reply", work(5e9), work(20e9))).toMatchObject([{ verdict: "GROWTH" }]);
  });
});
