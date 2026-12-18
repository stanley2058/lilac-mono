import { expect, test } from "bun:test";
import { Result } from "better-result";
import { resumeClerkSession } from "../src/clerk-session-resume";
import { WebRequestFailed } from "../src/http";

async function resumeSetup(outcome: "success" | "missing" | "failure" | "canceled" | "rejected") {
  const controller = new AbortController();
  const token = Promise.withResolvers<string | null>();
  const events: string[] = [];
  const task = resumeClerkSession({
    getToken: () => token.promise,
    establish: async (value) => {
      events.push(`exchange ${value}`);
      return outcome === "rejected"
        ? Result.err(new WebRequestFailed({ code: "forbidden", message: "Account not added" }))
        : Result.ok();
    },
    signal: controller.signal,
    onSignedIn: async () => {
      events.push("bootstrap");
    },
    onError: (message) => events.push(message),
  });
  expect(events).toEqual([]);
  if (outcome === "canceled") controller.abort();
  if (outcome === "failure") token.reject(new Error("refresh failed"));
  else token.resolve(outcome === "missing" ? null : "refreshed-token");
  await task;
  return events;
}

test("a live Clerk session is exchanged before bootstrap restarts", async () => {
  expect(await resumeSetup("success")).toEqual(["exchange refreshed-token", "bootstrap"]);
});

test("an account Lilac rejects stays on the sign-in screen", async () => {
  expect(await resumeSetup("rejected")).toEqual(["exchange refreshed-token", "Account not added"]);
});

test("failed or expired Clerk sessions do not restart bootstrap", async () => {
  expect(await resumeSetup("missing")).toEqual(["Your session has expired. Sign in again."]);
  expect(await resumeSetup("failure")).toEqual([
    "Could not refresh your session. Retry connection.",
  ]);
});

test("leaving sign-in during refresh prevents a stale bootstrap", async () => {
  expect(await resumeSetup("canceled")).toEqual([]);
});
