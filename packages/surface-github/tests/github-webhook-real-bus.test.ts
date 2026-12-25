import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { type LilacMessageForTopic } from "@stanley2058/lilac-event-bus";
import { createLogger } from "@stanley2058/lilac-utils";
import { Result } from "better-result";
import { z } from "zod";
import { RequestDeliverySqliteFailure } from "@stanley2058/lilac-request-delivery/types";
import {
  createRealCoreBusFixture,
  requireBusOk,
  withBusDeadline,
} from "../../request-delivery/tests/helpers/real-core-bus";
import {
  decodeGithubWebhookEvent,
  githubWebhookApi,
  handleEvent,
  superviseGithubWebhookHandler,
} from "../src/webhook/github-webhook-server";
import {
  clearGithubRequest,
  getGithubAck,
  getGithubLatestRequestForSession,
  getGithubRequestMeta,
} from "../src/github-state";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const core = await createRealCoreBusFixture();
  const { bus, transportBus } = core;
  const unexpected = async (): Promise<never> => {
    throw new Error("Unexpected external operation");
  };
  const received: LilacMessageForTopic<"cmd.request">[] = [];
  const waiters = new Map<number, ReturnType<typeof Promise.withResolvers<void>>>();
  const subscription = requireBusOk(
    await transportBus.subscribeTopic(
      "cmd.request",
      {
        mode: "fanout",
        subscriptionId: "github-contract",
        startFrom: "beginning",
        batch: { maxWaitMs: 10 },
      },
      async (message) => {
        received.push(message);
        waiters.get(received.length)?.resolve();
        return Result.ok(undefined);
      },
      () => "dead-letter",
    ),
  );
  const waitReceived = async (count: number) => {
    if (received.length < count) {
      const waiter = Promise.withResolvers<void>();
      waiters.set(count, waiter);
      await withBusDeadline(waiter.promise, `GitHub delivery ${count}`);
    }
    await core.waitForCommit(received[count - 1]!.id, "cmd.request");
  };
  // The bus trims acknowledged entries in the background, so count every entry ever added.
  const publishedCount = async () => {
    const stream = `${core.keyPrefix}:v2:cmd.request`;
    const info = z.array(z.unknown()).parse(await core.redis.xinfo("STREAM", stream));
    return z.number().parse(info[info.indexOf("entries-added") + 1]);
  };
  const deleted: number[] = [];
  let sha = "head-1";
  const api: typeof githubWebhookApi = {
    addEyesReactionToIssue: async () => 42,
    addEyesReactionToIssueComment: async () => 43,
    getIssue: async () => ({ title: "Synthetic issue", body: null, comments: 1 }),
    getPullRequest: async () => ({
      title: "Synthetic PR",
      body: null,
      head: { sha, ref: "branch" },
      base: { ref: "main" },
    }),
    listIssueComments: async () => [],
    createIssueComment: unexpected,
    hasGithubCollaboratorPermission: async ({ login }) => login === "synthetic-owner",
    deleteIssueCommentReactionById: async ({ reactionId }) => {
      deleted.push(reactionId);
    },
    deleteIssueReactionById: async ({ reactionId }) => {
      deleted.push(reactionId);
    },
  };
  const repo = `synthetic/${crypto.randomUUID()}`;
  const session = `${repo}#1`;
  const requestIds = new Set<string>();
  const run = async (
    event: string,
    payload: unknown,
    deliveryId?: string,
    botLogins: readonly string[] = ["lilac"],
  ) => {
    const result = await handleEvent({
      bus,
      api,
      logger: createLogger({ module: "github-durable-test" }),
      event,
      projected: decodeGithubWebhookEvent(event, payload),
      botLogins,
      deliveryId,
    });
    if (result.requestId) requestIds.add(result.requestId);
    return result;
  };
  cleanups.push(async () => {
    for (const requestId of requestIds) clearGithubRequest(requestId);
    requireBusOk(await subscription.stop());
    await core.close();
  });
  return {
    core,
    received,
    waitReceived,
    publishedCount,
    deleted,
    api,
    session,
    run,
    changeHead: () => {
      sha = "head-2";
    },
    comment: {
      action: "created",
      repository: { full_name: repo },
      issue: { number: 1 },
      comment: {
        id: 123,
        body: "@lilac investigate",
        author_association: "OWNER",
        user: { login: "synthetic-owner" },
      },
    },
    review: {
      action: "review_requested",
      repository: { full_name: repo },
      pull_request: { number: 1, head: { sha } },
      requested_reviewer: { login: "lilac" },
      sender: { login: "synthetic-owner" },
    },
  };
}

describe("GitHub webhook real bus contracts", () => {
  it("deduplicates delayed mentions and preserves newer acknowledgement ownership", async () => {
    const f = await fixture();
    const first = await f.run("issue_comment", f.comment, "first");
    const newer = await f.run(
      "issue_comment",
      { ...f.comment, comment: { ...f.comment.comment, id: 456 } },
      "newer",
    );
    const ack = getGithubAck(newer.requestId!);
    expect((await f.run("issue_comment", f.comment, "first")).requestId).toBe(first.requestId);
    await f.waitReceived(2);
    expect(await f.publishedCount()).toBe(2);
    expect(getGithubLatestRequestForSession(f.session)).toBe(newer.requestId);
    expect(getGithubRequestMeta(newer.requestId!)?.superseded).not.toBe(true);
    expect(getGithubAck(newer.requestId!)).toEqual(ack);
    expect(f.deleted).toEqual([]);
  });

  it("delivers unique review, replacement and interrupt identities with the original actor", async () => {
    const f = await fixture();
    const first = await f.run("pull_request", f.review, "review-one");
    const second = await f.run("pull_request", f.review, "review-two");
    expect(first.requestId).not.toBe(second.requestId);
    f.changeHead();
    const sync = {
      ...f.review,
      action: "synchronize",
      pull_request: { number: 1, head: { sha: "head-2" } },
    };
    const replacement = await f.run("pull_request", sync, "synchronize");
    await f.waitReceived(4);
    expect(f.received.map((message) => message.data.queue)).toEqual([
      "prompt",
      "prompt",
      "prompt",
      "interrupt",
    ]);
    expect(new Set(f.received.map((message) => message.data.requestDeliveryId)).size).toBe(4);
    for (const message of f.received)
      expect(z.uuid().safeParse(message.data.requestDeliveryId).success).toBe(true);
    expect(f.received[2]!.headers?.request_id).toBe(replacement.requestId);
    expect(f.received[2]!.data.raw).toMatchObject({
      authenticatedActor: { platform: "github", userId: "synthetic-owner" },
      github: { restartedFrom: second.requestId, headSha: "head-2" },
    });
    expect(f.received[3]!.headers?.request_id).toBe(second.requestId);
    expect(f.received[3]!.data.raw).toEqual({ cancel: true, requiresActive: true });
    expect(getGithubAck(second.requestId!)).toBeUndefined();
    expect(getGithubAck(replacement.requestId!)?.reactionId).toBe(42);
    await f.run("pull_request", sync, "synchronize");
    expect(await f.publishedCount()).toBe(4);
  });

  it("ignores review requests from outsiders and requests when the bot login is unknown", async () => {
    const f = await fixture();
    const outsider = { ...f.review, sender: { login: "outsider" } };
    expect((await f.run("pull_request", outsider, "outsider")).handled).toBe(false);
    const unsigned = { ...f.review, sender: undefined };
    expect((await f.run("pull_request", unsigned, "no-sender")).handled).toBe(false);
    expect((await f.run("pull_request", f.review, "no-login", [])).handled).toBe(false);
    expect(await f.publishedCount()).toBe(0);
    expect(getGithubLatestRequestForSession(f.session)).toBeUndefined();
  });

  it("reviews the commit in the request and ignores a delayed push event", async () => {
    const f = await fixture();
    f.changeHead();
    await f.run("pull_request", f.review, "review");
    const sync = {
      ...f.review,
      action: "synchronize",
      pull_request: { number: 1, head: { sha: "head-1b" } },
    };
    expect((await f.run("pull_request", sync, "synchronize")).handled).toBe(false);
    await f.waitReceived(1);
    expect(await f.publishedCount()).toBe(1);
    expect(f.received[0]!.data.raw).toMatchObject({ github: { headSha: "head-1" } });
  });

  it("does not restart a review when an outsider pushes", async () => {
    const f = await fixture();
    const review = await f.run("pull_request", f.review, "review");
    f.changeHead();
    const sync = {
      ...f.review,
      action: "synchronize",
      pull_request: { number: 1, head: { sha: "head-2" } },
      sender: { login: "outsider" },
    };
    expect((await f.run("pull_request", sync, "synchronize")).handled).toBe(false);
    expect(await f.publishedCount()).toBe(1);
    expect(getGithubLatestRequestForSession(f.session)).toBe(review.requestId);
  });

  it("keeps missing delivery headers valid and independent", async () => {
    const f = await fixture();
    await f.run("issue_comment", f.comment);
    await f.run("issue_comment", { ...f.comment, comment: { ...f.comment.comment, id: 456 } }, "");
    await f.waitReceived(2);
    expect(new Set(f.received.map((message) => message.data.requestDeliveryId)).size).toBe(2);
    for (const message of f.received)
      expect(z.uuid().safeParse(message.data.requestDeliveryId).success).toBe(true);
  });

  it("cleans failed mention state and delivers a retry through the same prepared identity", async () => {
    const f = await fixture();
    const prepare = spyOn(f.core.coordinator, "prepareAndPublish").mockResolvedValueOnce(
      Result.err(
        new RequestDeliverySqliteFailure({
          operation: "prepare",
          code: "SQLITE_FULL",
          message: "Synthetic storage failure",
        }),
      ),
    );
    const result = await superviseGithubWebhookHandler({
      reportFatalError: (error) => {
        throw error;
      },
      run: () => f.run("issue_comment", f.comment, "retry-mention"),
    });
    prepare.mockRestore();
    expect(result.isErr()).toBe(true);
    expect(await f.publishedCount()).toBe(0);
    expect(f.deleted).toEqual([43]);
    expect(getGithubLatestRequestForSession(f.session)).toBeUndefined();
    expect(getGithubAck(`github:${f.session}:123`)).toBeUndefined();
    await f.run("issue_comment", f.comment, "retry-mention");
    await f.waitReceived(1);
    expect(await f.publishedCount()).toBe(1);
  });

  it("keeps the state of a mention that Core publishes later", async () => {
    const f = await fixture();
    const publish = spyOn(f.core.raw, "publishClaimedRequest").mockRejectedValueOnce(
      new Error("Synthetic transport interruption"),
    );
    const { requestId } = await f.run("issue_comment", f.comment, "pending-mention");
    publish.mockRestore();
    expect(await f.publishedCount()).toBe(0);
    expect(f.deleted).toEqual([]);
    expect(getGithubLatestRequestForSession(f.session)).toBe(requestId!);
    expect(getGithubAck(requestId!)?.reactionId).toBe(43);
    requireBusOk(await f.core.coordinator.recoverPreparedPublications(f.core.publisher));
    await f.waitReceived(1);
    expect(f.received[0]!.headers?.request_id).toBe(requestId!);
  });

  async function replaceReview(f: Awaited<ReturnType<typeof fixture>>) {
    const original = await f.run("pull_request", f.review, "review");
    f.changeHead();
    const sync = {
      ...f.review,
      action: "synchronize",
      pull_request: { number: 1, head: { sha: "head-2" } },
    };
    return { original, synchronize: () => f.run("pull_request", sync, "synchronize") };
  }

  function expectOneCancellation(
    f: Awaited<ReturnType<typeof fixture>>,
    originalId: string | undefined,
    replacementId: string,
  ) {
    expect(f.received.map((message) => message.data.queue)).toEqual([
      "prompt",
      "prompt",
      "interrupt",
    ]);
    expect(f.received[2]!.headers?.request_id).toBe(originalId!);
    expect(getGithubLatestRequestForSession(f.session)).toBe(replacementId);
    expect(getGithubAck(replacementId)?.reactionId).toBe(42);
  }

  it("sends the cancellation of a replaced review again when it could not be stored", async () => {
    const f = await fixture();
    const { original, synchronize } = await replaceReview(f);
    const prepareAndPublish = f.core.coordinator.prepareAndPublish.bind(f.core.coordinator);
    const prepare = spyOn(f.core.coordinator, "prepareAndPublish").mockImplementation(
      async (...args) =>
        args[0].requestId === original.requestId
          ? Result.err(
              new RequestDeliverySqliteFailure({
                operation: "prepare",
                code: "SQLITE_FULL",
                message: "Synthetic storage failure",
              }),
            )
          : prepareAndPublish(...args),
    );
    const failed = await superviseGithubWebhookHandler({
      reportFatalError: (error) => {
        throw error;
      },
      run: synchronize,
    });
    prepare.mockRestore();
    expect(failed.isErr()).toBe(true);
    expect(await f.publishedCount()).toBe(2);
    const replacementId = getGithubLatestRequestForSession(f.session)!;
    cleanups.push(async () => clearGithubRequest(replacementId));
    expect(getGithubRequestMeta(replacementId)?.pr?.pendingInterrupt).toBeDefined();
    await synchronize();
    await f.waitReceived(3);
    expectOneCancellation(f, original.requestId, replacementId);
    await synchronize();
    expect(await f.publishedCount()).toBe(3);
  });

  for (const failureStage of ["before-write", "after-write"] as const) {
    it(`leaves a replacement cancellation to Core after a ${failureStage} failure without duplicate publication`, async () => {
      const f = await fixture();
      const { original, synchronize } = await replaceReview(f);
      const interrupts: string[] = [];
      const originalPublish = f.core.raw.publishClaimedRequest.bind(f.core.raw);
      const publish = spyOn(f.core.raw, "publishClaimedRequest").mockImplementation(
        async (...args) => {
          if (args[1].headers?.request_id !== original.requestId) return originalPublish(...args);
          interrupts.push(args[2].requestDeliveryId);
          if (failureStage === "after-write") await originalPublish(...args);
          throw new Error("Synthetic interrupt failure");
        },
      );
      const replacementId = (await synchronize()).requestId!;
      publish.mockRestore();
      expect(replacementId).not.toBe(original.requestId!);
      expect(getGithubRequestMeta(replacementId)?.pr?.pendingInterrupt).toBeUndefined();
      expect(await f.publishedCount()).toBe(failureStage === "before-write" ? 2 : 3);
      // Model expiry of the interrupted producer's lease without waiting 30 seconds.
      await f.core.redis.pexpire(
        `${f.core.keyPrefix}:v2:request-publication-claim:${interrupts[0]}`,
        0,
      );
      requireBusOk(await f.core.coordinator.recoverPreparedPublications(f.core.publisher));
      await f.waitReceived(3);
      expectOneCancellation(f, original.requestId, replacementId);
      await synchronize();
      expect(await f.publishedCount()).toBe(3);
    });
  }
});
