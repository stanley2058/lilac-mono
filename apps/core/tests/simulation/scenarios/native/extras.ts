import type { ExtendCore } from "../../models/core-extension";
import { loadJobs, SimulatedJobs } from "../../models/jobs";
import type { ModelCall } from "../../models/language-model";
import { NATIVE_REQUEST_DB } from "../../models/native-pipeline";
import type { ClientSession } from "../../models/native-client";
import { SimulatedPosts } from "../../models/native-posts";
import { loadQuestions, SimulatedQuestions } from "../../models/questions";
import type { Production } from "../../production";
import type { Actions } from "../client/actions";
import type { Scene } from "../client/scene";
import { jobChecks } from "../core/job-checks";
import type { Check } from "../core/state";
import { ArchivedJobs, DiscardedJobs } from "./discarded-jobs";
import { Regrets } from "./regrets";
import { PostChecks } from "./post-checks";
import { QuestionUsers } from "./question-users";
import type { NativeState } from "./state";
import { runExtra } from "./run-extra";
import { scheduleExtra } from "./schedule-extra";
import { secretExtra } from "./secret-extra";
import { subagentExtra } from "./subagent-extra";
import { toolExtra } from "./tool-extra";

/** What the model of a case can do besides its answers. Most cases have none of it, so that they stay fast. */
export const EXTRAS = [
  "none",
  "none",
  "none",
  "jobs",
  "questions",
  "posts",
  "tools",
  "subagents",
  "runs",
  "schedules",
  "secrets",
] as const;

export type Extra = Check & {
  readonly extendCore: ExtendCore;
  /** Whether something besides a message has given the model a reason to speak. */
  hasNews(call: ModelCall): boolean;
  /** Whether a run waits for one of its users. */
  isWaiting(): boolean;
  /** What Core still has to do for it. */
  unfinished(): readonly string[];
  /** Once nothing waits any more. */
  checkRest(): void;
  /** Users keep nothing waiting any more. */
  afterFaults(): void;
  close(): void;
};

/** They come after the model, which has to know what it can do before anybody else listens to it. */
export type Users = {
  readonly scene: () => Scene;
  readonly rewind: (session: ClientSession, target: number) => void;
  readonly actions: () => Actions;
};

export const NONE: Extra = {
  extendCore: () => ({}),
  check() {},
  hasNews: () => false,
  isWaiting: () => false,
  unfinished: () => [],
  checkRest() {},
  afterFaults() {},
  close() {},
};

async function jobExtra(
  state: NativeState,
  production: Production,
  people: Users,
  restart: () => void,
): Promise<Extra> {
  const { simulation, model } = state;
  const loaded = await loadJobs(production);
  const areTogether = (message: string, other: string): boolean =>
    state.threadOf(message) === state.threadOf(other);
  const jobs = new SimulatedJobs(simulation, model, loaded, production.Result, areTogether);
  const archived = new ArchivedJobs(state, jobs);
  const check = jobChecks(
    state,
    jobs,
    { look() {} },
    { isDiskSlow: true, isDiscarded: (name) => archived.has(name) },
  );
  const discarded = new DiscardedJobs(state, jobs, restart);
  const regrets = new Regrets(state, jobs, people.scene, people.rewind);
  return {
    ...NONE,
    extendCore: jobs.extendCore,
    check() {
      archived.look();
      check.check();
      discarded.check();
      regrets.check();
    },
    // A summary does not say that the end of a job was in what it stands for.
    hasNews: (call) =>
      (call.isCompacted && jobs.jobs.size > 0) ||
      jobs.news.some((news) => news.call === call && news.isFresh),
    unfinished: () => check.unfinished(),
    close() {
      jobs[Symbol.dispose]();
      check.close();
    },
  };
}

async function questionExtra(
  state: NativeState,
  production: Production,
  scene: () => Scene,
): Promise<Extra> {
  const { simulation, model } = state;
  const loaded = await loadQuestions(production);
  const questions = new SimulatedQuestions(
    simulation,
    model,
    loaded,
    production.Result,
    NATIVE_REQUEST_DB,
    "native",
  );
  const users = new QuestionUsers(state, questions, scene);
  return {
    ...NONE,
    extendCore: questions.extendCore,
    check() {
      users.look();
      users.check();
    },
    isWaiting: () => users.isAwaited,
    checkRest: () => users.requireEnds(),
    afterFaults: () => users.hurry(),
    close: () => users.close(),
  };
}

function postExtra(state: NativeState): Extra {
  const { simulation, model, history } = state;
  const posts = new SimulatedPosts(simulation, model, () =>
    history.order.filter((id) => !history.thread(id).deleted),
  );
  const checks = new PostChecks(state, posts);
  return {
    ...NONE,
    extendCore: posts.extendCore,
    check: () => checks.check(),
    unfinished: () => checks.missing(),
  };
}

/** Comes before anything else that listens to the model. */
export async function extraOf(
  kind: string,
  state: NativeState,
  production: Production,
  people: Users,
  restart: () => void,
): Promise<Extra> {
  switch (kind) {
    case "jobs":
      return jobExtra(state, production, people, restart);
    case "questions":
      return questionExtra(state, production, people.scene);
    case "posts":
      return postExtra(state);
    case "tools":
      return toolExtra(state, production, people);
    case "subagents":
      return subagentExtra(state, production, people);
    case "secrets":
      return secretExtra(state, production, people);
    case "runs":
      return runExtra(state, production, people);
    case "schedules":
      return scheduleExtra(state, production, people);
    default:
      return NONE;
  }
}
