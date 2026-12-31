import { expect, test } from "bun:test";
import { ArchivedJobs } from "./scenarios/native/discarded-jobs";

type State = ConstructorParameters<typeof ArchivedJobs>[0];
type Jobs = ConstructorParameters<typeof ArchivedJobs>[1];

test("archiving discards the jobs that the conversation has at that moment, and no later or other ones", () => {
  const thread = { id: "thread-1", archived: false };
  const jobs = new Map<string, { name: string; message: string }>();
  const start = (name: string, message: string) => jobs.set(name, { name, message });
  const history = { threads: new Map([["thread-1", thread]]) };
  const threadOf = (message: string) => (message === "elsewhere" ? "thread-2" : "thread-1");
  const archived = new ArchivedJobs({ history, threadOf } as unknown as State, { jobs } as Jobs);

  start("job-1", "ask-1");
  start("job-2", "elsewhere");
  archived.look();
  expect(archived.has("job-1")).toBe(false);

  thread.archived = true;
  archived.look();
  start("job-3", "ask-1");
  archived.look();
  thread.archived = false;
  archived.look();
  expect(["job-1", "job-2", "job-3"].filter((name) => archived.has(name))).toEqual(["job-1"]);

  thread.archived = true;
  archived.look();
  expect(archived.has("job-3")).toBe(true);
});
