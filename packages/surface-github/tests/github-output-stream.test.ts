import { describe, expect, it } from "bun:test";
import { Result } from "better-result";

import {
  SurfacePermissionDenied,
  SurfaceUnavailable,
  type SurfaceOutputPart,
  type SurfaceOutputPartDisposition,
} from "@stanley2058/lilac-surface-contracts/adapter";
import { AnswerMessages } from "@stanley2058/lilac-surface-contracts/answer-messages";
import { isMarkedGithubAgentComment } from "../src/github-comment-marker";
import { GithubOutputStream } from "../src/output/github-output-stream";
import { instantClock } from "../../utils/tests/instant-clock";

type StreamApi = ConstructorParameters<typeof GithubOutputStream>[1];

function createApi(comments: string[], overrides: Partial<StreamApi> = {}): StreamApi {
  return {
    createComment: async (body) => {
      comments.push(body);
      return Result.ok({ id: 1 });
    },
    listCommentsSince: async () => Result.ok([]),
    resolveWebBaseUrl: async () => "https://github.com",
    ...overrides,
  };
}

describe("GithubOutputStream", () => {
  it("distinguishes visible, terminal-only, and ignored presentation parts", async () => {
    const stream = new GithubOutputStream(
      { platform: "github", channelId: "octo/repo#1" },
      createApi([]),
    );
    const optionalParts = [
      { type: "text.delta", delta: "Visible text" },
      {
        type: "reasoning.status",
        update: { startedAtMs: 1, detailText: "thinking" },
      },
      {
        type: "tool.status",
        update: { toolCallId: "tool", display: "bash pwd", status: "start" },
      },
      { type: "meta.stats", line: "stats" },
      {
        type: "attachment.add",
        attachment: {
          kind: "file",
          mimeType: "text/plain",
          filename: "result.txt",
          bytes: new Uint8Array([1]),
        },
      },
    ] satisfies readonly SurfaceOutputPart[];

    const dispositions: SurfaceOutputPartDisposition[] = [];
    for (const part of optionalParts) {
      const result = await stream.push(part);
      if (result.status === "error") throw result.error;
      dispositions.push(result.value);
    }
    expect(dispositions).toEqual(["visible", "ignored", "terminal", "ignored", "terminal"]);
    await expect(stream.abort("test")).resolves.toEqual(Result.ok(undefined));
  });

  it("does not resolve the web host without a reply target", async () => {
    const comments: string[] = [];
    const stream = new GithubOutputStream(
      { platform: "github", channelId: "octo/repo#47" },
      createApi(comments, {
        resolveWebBaseUrl: async () => {
          throw new Error("no reply target, the host must not be resolved");
        },
      }),
    );
    await stream.push({ type: "text.set", text: "plain" });

    const finished = await stream.finish();

    expect(finished.status).toBe("ok");
    expect(comments[0]).not.toContain("In reply to");
  });
});

it("splits large final output within GitHub's comment limit", async () => {
  const comments: string[] = [];
  const stream = new GithubOutputStream(
    { platform: "github", channelId: "owner/repo#1" },
    createApi(comments),
  );
  await stream.push({ type: "text.set", text: "x".repeat(140_000) });
  const result = await stream.finish();
  expect(result.isOk()).toBe(true);
  expect(comments).toHaveLength(3);
  expect(comments.every((comment) => comment.length <= 65_536)).toBe(true);
});

it("splits at a line end and keeps a code block a code block", async () => {
  const comments: string[] = [];
  const stream = new GithubOutputStream(
    { platform: "github", channelId: "owner/repo#1" },
    createApi(comments),
  );
  const lines = Array.from({ length: 5_000 }, (_, index) => `line ${index} of the program`);
  await stream.push({
    type: "text.set",
    text: ["Here it is:", "~~~ts", ...lines, "~~~", "Done."].join("\n"),
  });

  await stream.finish();

  expect(comments).toHaveLength(2);
  expect(comments.every((comment) => comment.length <= 65_536)).toBe(true);
  const [first, second] = comments.map((comment) => comment.split("\n"));
  expect(first?.at(-1)).toBe("~~~");
  expect(second?.[2]).toBe("~~~ts");
  const posted = [...first!, ...second!].filter((line) => line.startsWith("line "));
  expect(posted).toEqual(lines);
});

it("splits a long line between two words", async () => {
  const comments: string[] = [];
  const stream = new GithubOutputStream(
    { platform: "github", channelId: "owner/repo#1" },
    createApi(comments),
  );
  await stream.push({ type: "text.set", text: "sentence ".repeat(10_000) });

  await stream.finish();

  const words = comments.flatMap((comment) => comment.split("\n")[2]!.trim().split(" "));
  expect(words).toHaveLength(10_000);
  expect(new Set(words)).toEqual(new Set(["sentence"]));
});

it("posts an answer although an earlier one with the same text is in the list", async () => {
  const comments: Array<{ id: number; body: string }> = [];
  const answer = async (failures: number) => {
    const stream = new GithubOutputStream(
      { platform: "github", channelId: "owner/repo#1" },
      createApi([], {
        createComment: async (body) => {
          if (failures-- > 0) {
            return Result.err(
              new SurfaceUnavailable({
                platform: "github",
                operation: "finish-output",
                message: "502",
              }),
            );
          }
          comments.push({ id: comments.length + 1, body });
          return Result.ok({ id: comments.length });
        },
        listCommentsSince: async () => Result.ok(comments),
      }),
      { retryClock: instantClock() },
    );
    await stream.push({ type: "text.set", text: "Done." });
    const finished = await stream.finish();
    if (finished.isErr()) throw finished.error;
    return finished.value.last.messageId;
  };

  expect(await answer(0)).toBe("1");
  expect(await answer(1)).toBe("2");
  expect(comments).toHaveLength(2);
  expect(comments.every(({ body }) => isMarkedGithubAgentComment(body))).toBe(true);
});

it("ends the retries of a comment on a cancel", async () => {
  const waiting = Promise.withResolvers<void>();
  const stream = new GithubOutputStream(
    { platform: "github", channelId: "owner/repo#1" },
    createApi([], {
      createComment: async () =>
        Result.err(
          new SurfaceUnavailable({
            platform: "github",
            operation: "finish-output",
            message: "502",
          }),
        ),
    }),
    {
      retryClock: {
        now: () => 0,
        sleep: () => {
          waiting.resolve();
          return new Promise(() => {});
        },
      },
    },
  );
  await stream.push({ type: "text.set", text: "Done." });

  const finished = stream.finish();
  await waiting.promise;
  await stream.abort("cancel");

  expect((await finished).isErr()).toBe(true);
});

describe("a cancel while the answer is posted", () => {
  const refused = () =>
    Result.err(
      new SurfaceUnavailable({ platform: "github", operation: "finish-output", message: "502" }),
    );

  it("posts no other part after the one that is on its way", async () => {
    const comments: string[] = [];
    const stream: GithubOutputStream = new GithubOutputStream(
      { platform: "github", channelId: "owner/repo#1" },
      createApi(comments, {
        createComment: async (body) => {
          comments.push(body);
          await stream.abort("cancel");
          return Result.ok({ id: comments.length });
        },
      }),
    );
    await stream.push({ type: "text.set", text: "x".repeat(140_000) });

    expect((await stream.finish()).isErr()).toBe(true);
    expect(comments).toHaveLength(1);
  });

  it("does not post a part again that it is looking for", async () => {
    let calls = 0;
    const stream: GithubOutputStream = new GithubOutputStream(
      { platform: "github", channelId: "owner/repo#1" },
      createApi([], {
        createComment: async () => {
          calls += 1;
          return refused();
        },
        listCommentsSince: async () => {
          await stream.abort("cancel");
          return Result.ok([]);
        },
      }),
      { retryClock: instantClock() },
    );
    await stream.push({ type: "text.set", text: "Done." });

    expect((await stream.finish()).isErr()).toBe(true);
    expect(calls).toBe(1);
  });
});

it("waits for the rate limit of each part, and still finds a part whose reply was lost", async () => {
  const comments: { id: number; body: string }[] = [];
  const stream = new GithubOutputStream(
    { platform: "github", channelId: "owner/repo#1" },
    createApi([], {
      createComment: async (body, retries) => {
        expect(await retries.wait(110_000)).toBe(true);
        comments.push({ id: comments.length, body });
        if (comments.length < 3) return Result.ok({ id: comments.length - 1 });
        return Result.err(
          new SurfaceUnavailable({
            platform: "github",
            operation: "finish-output",
            message: "502",
          }),
        );
      },
      listCommentsSince: async () => Result.ok(comments),
    }),
    { retryClock: instantClock() },
  );
  await stream.push({ type: "text.set", text: "x".repeat(140_000) });

  expect((await stream.finish()).unwrap("finish").created).toHaveLength(3);
  expect(comments).toHaveLength(3);
});

it("looks through no other page after a cancel", async () => {
  const pages: number[] = [];
  const stream: GithubOutputStream = new GithubOutputStream(
    { platform: "github", channelId: "owner/repo#1" },
    createApi([], {
      createComment: async () =>
        Result.err(
          new SurfaceUnavailable({
            platform: "github",
            operation: "finish-output",
            message: "502",
          }),
        ),
      listCommentsSince: async (_sinceMs, page) => {
        pages.push(page);
        if (pages.length > 3) return Result.ok([]);
        await stream.abort("cancel");
        return Result.ok(Array.from({ length: 100 }, (_, id) => ({ id, body: "edited" })));
      },
    }),
    { retryClock: instantClock() },
  );
  await stream.push({ type: "text.set", text: "Done." });

  expect((await stream.finish()).isErr()).toBe(true);
  expect(pages).toEqual([1]);
});

it("finds its comment behind a full page of changed ones", async () => {
  const comments = Array.from({ length: 100 }, (_, id) => ({ id, body: "edited" }));
  const stream = new GithubOutputStream(
    { platform: "github", channelId: "owner/repo#1" },
    createApi([], {
      createComment: async (body) => {
        comments.push({ id: comments.length, body });
        return Result.err(
          new SurfaceUnavailable({
            platform: "github",
            operation: "finish-output",
            message: "no response",
          }),
        );
      },
      listCommentsSince: async (_sinceMs, page) =>
        Result.ok(comments.slice((page - 1) * 100, page * 100)),
    }),
    { retryClock: instantClock() },
  );
  await stream.push({ type: "text.set", text: "Done." });

  const finished = await stream.finish();
  if (finished.isErr()) throw finished.error;
  expect(finished.value.last.messageId).toBe("100");
  expect(comments).toHaveLength(101);
});

describe("a comment that GitHub does not confirm", () => {
  const failures = {
    unavailable: new SurfaceUnavailable({
      platform: "github",
      operation: "finish-output",
      message: "no response",
    }),
    denied: new SurfacePermissionDenied({
      platform: "github",
      operation: "finish-output",
      message: "locked",
    }),
  };

  /** Fails the second create call, after GitHub has stored the comment or before. */
  async function postThreeParts(input: {
    readonly failure: keyof typeof failures;
    readonly stored: boolean;
  }) {
    const comments: Array<{ id: number; body: string }> = [];
    const clock = instantClock();
    let calls = 0;
    const stream = new GithubOutputStream(
      { platform: "github", channelId: "owner/repo#1" },
      createApi([], {
        createComment: async (body) => {
          calls += 1;
          const failed = calls === 2;
          const comment = { id: 100 + calls, body };
          if (!failed || input.stored) comments.push(comment);
          return failed ? Result.err(failures[input.failure]) : Result.ok({ id: comment.id });
        },
        listCommentsSince: async () =>
          Result.ok(comments.map(({ id, body }) => ({ id, body: `${body}\r\n` }))),
      }),
      { retryClock: clock },
    );
    await stream.push({ type: "text.set", text: "x".repeat(140_000) });
    return { result: await stream.finish(), comments, clock };
  }

  it.each([true, false])("is posted exactly once when stored is %p", async (stored) => {
    const { result, comments, clock } = await postThreeParts({ failure: "unavailable", stored });

    if (result.isErr()) throw result.error;
    expect(result.value.created.map((ref) => ref.messageId)).toEqual(
      comments.map((comment) => String(comment.id)),
    );
    expect(comments).toHaveLength(3);
    expect(clock.waits).toEqual([1_000]);
  });

  it("is not repeated when GitHub refuses it", async () => {
    const { result, comments, clock } = await postThreeParts({ failure: "denied", stored: false });

    expect(result.isErr()).toBe(true);
    expect(comments).toHaveLength(1);
    expect(clock.waits).toEqual([]);
  });
});

it("goes on after a crash without posting a part again", async () => {
  const text = "x".repeat(140_000);
  const comments: string[] = [];
  const posted: Array<{ id: number; body: string }> = [];
  const messages = new AnswerMessages();
  const finish = async (createComment: StreamApi["createComment"]) => {
    const stream = new GithubOutputStream(
      { platform: "github", channelId: "owner/repo#1" },
      createApi(comments, { createComment, listCommentsSince: async () => Result.ok(posted) }),
      { messages, retryClock: instantClock() },
    );
    await stream.push({ type: "text.set", text });
    return stream.finish();
  };

  const second = Promise.withResolvers<void>();
  void finish(async (body) => {
    comments.push(body);
    posted.push({ id: comments.length, body });
    if (comments.length === 1) return Result.ok({ id: 1 });
    // GitHub has the second comment, and Core ends before it hears of it.
    second.resolve();
    return new Promise<never>(() => {});
  });
  await second.promise;
  const finished = await finish(async (body) => {
    comments.push(body);
    return Result.ok({ id: comments.length });
  });

  expect(comments).toHaveLength(3);
  expect(finished.unwrap().created.map(({ messageId }) => messageId)).toEqual(["1", "2", "3"]);
});

it("finds the comments of an answer that no record has, and posts only the missing one", async () => {
  const text = "x".repeat(100_000);
  const comments: string[] = [];
  const posted: Array<{ id: number; body: string }> = [];
  const finish = async (otherIds: readonly string[] = []) => {
    const stream = new GithubOutputStream(
      { platform: "github", channelId: "owner/repo#1" },
      createApi(comments, {
        createComment: async (body) => {
          comments.push(body);
          posted.push({ id: comments.length, body });
          return Result.ok({ id: comments.length });
        },
        listCommentsSince: async () => Result.ok(posted),
      }),
      {
        messages: new AnswerMessages(),
        mayBePosted: true,
        isOfOtherRequest: ({ messageId }) => otherIds.includes(messageId),
        retryClock: instantClock(),
      },
    );
    await stream.push({ type: "text.set", text });
    return (await stream.finish()).unwrap().created.map(({ messageId }) => messageId);
  };
  expect(await finish()).toEqual(["1", "2"]);

  posted.pop();
  expect(await finish()).toEqual(["1", "3"]);
  expect(await finish(["1"])).toEqual(["4", "3"]);
});
