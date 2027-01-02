import { Result } from "better-result";

import { AnswerMessages } from "@stanley2058/lilac-surface-contracts/answer-messages";
import type { GithubSessionRef, MsgRef } from "@stanley2058/lilac-surface-contracts/types";
import {
  SurfaceUnavailable,
  type SurfaceOperationResult,
  type SurfaceOutputPart,
  type SurfaceOutputPartDisposition,
  type SurfaceOutputResult,
  type SurfaceOutputStream,
} from "@stanley2058/lilac-surface-contracts/adapter";

import { markGithubAgentComment } from "../github-comment-marker";
import { githubReplyPrefix } from "@stanley2058/lilac-surface-contracts/github/github-ids";
import {
  RetryBudget,
  retryTemporary,
  type RetryClock,
} from "@stanley2058/lilac-utils/retry-temporary";

export const COMMENT_LOOKUP_PAGE_SIZE = 100;
const COMMENT_LOOKUP_CLOCK_SKEW_MS = 5 * 60 * 1_000;
const COMMENT_MARKER = markGithubAgentComment("");

/** Tells a part of an answer from every other comment, also from one with the same text. */
function partMarker(key: string): string {
  return `<!-- lilac:part ${key} -->`;
}
const PART_KEY_MAX_CHARS = 36;
/** Redis keeps the output of a request for a day, so no answer is posted again later than that. */
const UNRECORDED_LOOKUP_MS = 25 * 60 * 60 * 1_000;

function textOfComment(body: string | undefined): string | undefined {
  if (!body?.startsWith(COMMENT_MARKER)) return undefined;
  const text = body.slice(COMMENT_MARKER.length).trimStart();
  return text.replace(/^<!-- lilac:part [^>]* -->/u, "").trim();
}

const FENCE_LINE_MAX_CHARS = 1_000;

/** The code fence that is still open at the end of the text. */
function openFence(text: string): { readonly line: string; readonly marker: string } | null {
  let open: { line: string; marker: string } | null = null;
  for (const line of text.split("\n")) {
    const [, marker, info] = /^\s*(`{3,}|~{3,})(.*)$/u.exec(line) ?? [];
    if (!marker || info === undefined) continue;
    if (open) {
      if (marker.startsWith(open.marker) && !info.trim()) open = null;
      continue;
    }
    if (marker.startsWith("`") && info.includes("`")) continue;
    open = { line, marker };
  }
  return open && open.line.length <= FENCE_LINE_MAX_CHARS ? open : null;
}

/** The last line end before the limit, else the last space, else the limit. */
function splitPoint(text: string, limit: number): number {
  for (const separator of ["\n", " "]) {
    const end = text.lastIndexOf(separator, limit - 1) + 1;
    if (end > limit / 2) return end;
  }
  const lastCodeUnit = text.charCodeAt(limit - 1);
  return lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? limit - 1 : limit;
}

function splitComment(text: string, capacity: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > capacity) {
    const end = splitPoint(rest, capacity - FENCE_LINE_MAX_CHARS - 1);
    const part = rest.slice(0, end);
    const fence = openFence(part);
    rest = rest.slice(end);
    if (!fence) {
      parts.push(part);
      continue;
    }
    parts.push(`${part}${part.endsWith("\n") ? "" : "\n"}${fence.marker}`);
    rest = `${fence.line}\n${rest}`;
  }
  parts.push(rest);
  return parts;
}

export class GithubOutputStream implements SurfaceOutputStream {
  private text = "";
  private created: MsgRef[] = [];
  private retries = RetryBudget.none();
  private readonly messages: AnswerMessages;

  constructor(
    private readonly sessionRef: GithubSessionRef,
    private readonly api: {
      createComment(
        body: string,
        retries: RetryBudget,
      ): Promise<SurfaceOperationResult<{ readonly id: number }>>;
      listCommentsSince(
        sinceMs: number,
        page: number,
        retries: RetryBudget,
      ): Promise<
        SurfaceOperationResult<readonly { readonly id: number; readonly body?: string }[]>
      >;
      resolveWebBaseUrl(): Promise<string>;
    },
    private readonly opts?: {
      replyTo?: MsgRef;
      retryClock?: RetryClock;
      messages?: AnswerMessages;
      mayBePosted?: boolean;
      mayStillWrite?: () => boolean;
      isOfOtherRequest?: (msgRef: MsgRef) => boolean;
    },
  ) {
    this.messages = opts?.messages ?? new AnswerMessages();
  }

  async push(
    part: SurfaceOutputPart,
  ): Promise<SurfaceOperationResult<SurfaceOutputPartDisposition>> {
    return Result.ok(this.applyPart(part));
  }

  private applyPart(part: SurfaceOutputPart): SurfaceOutputPartDisposition {
    switch (part.type) {
      case "text.delta": {
        // GitHub surface posts once at finish.
        this.text += part.delta;
        return "visible";
      }
      case "text.set": {
        this.text = part.text;
        return "visible";
      }
      case "attachment.add": {
        // GitHub omits binary attachments, but attachment-only replies still complete at finish.
        return "terminal";
      }
      case "reasoning.status": {
        return "ignored";
      }
      case "tool.status": {
        // GitHub has no tool UI, but tool-only replies still complete at finish.
        return "terminal";
      }
      case "meta.stats": {
        return "ignored";
      }
      default: {
        const _exhaustive: never = part;
        return _exhaustive;
      }
    }
  }

  /** GitHub comments have no native reply target, so replies carry a permalink prefix instead. */
  private async replyPrefix(): Promise<string> {
    const replyTo = this.opts?.replyTo;
    if (replyTo?.platform !== "github") return "";
    const webBaseUrl = await this.api.resolveWebBaseUrl();
    return githubReplyPrefix({
      sessionId: replyTo.channelId,
      messageId: replyTo.messageId,
      webBaseUrl,
    });
  }

  private refOf(id: number): MsgRef {
    return {
      platform: "github",
      channelId: this.sessionRef.channelId,
      messageId: String(id),
    };
  }

  /** Whether a comment without a record is this part of the answer. */
  private isUnrecordedPart(comment: { readonly id: number; readonly body?: string }, text: string) {
    if (!this.opts?.mayBePosted || textOfComment(comment.body) !== text.trim()) return false;
    const ref = this.refOf(comment.id);
    const isUsed = this.messages.list().some((message) => message.ref?.messageId === ref.messageId);
    return !isUsed && !this.opts.isOfOtherRequest?.(ref);
  }

  private async findPostedComment(
    isIt: (comment: { readonly id: number; readonly body?: string }) => boolean,
    sinceMs: number,
  ): Promise<SurfaceOperationResult<{ readonly id: number } | undefined>> {
    for (let page = 1; ; page += 1) {
      const listed = await this.api.listCommentsSince(sinceMs, page, this.retries.fork());
      if (listed.isErr()) return Result.err(listed.error);
      const posted = listed.value.find(isIt);
      const isLastPage = listed.value.length < COMMENT_LOOKUP_PAGE_SIZE;
      if (posted || isLastPage || this.retries.cancelled) return Result.ok(posted);
    }
  }

  /** The API retries a rate limit. After any other failure, the comment may exist already. */
  private async postComment(
    part: string,
    text: string,
  ): Promise<SurfaceOperationResult<{ readonly id: number }>> {
    // An earlier start of Core can have ended before it heard of the comment.
    const mayBePosted = this.opts?.mayBePosted === true;
    let mayExist = mayBePosted || this.messages.find(part) !== undefined;
    const { key, createdAt } = this.messages.claim(part);
    const partId = partMarker(key);
    const lookupMs = mayBePosted ? UNRECORDED_LOOKUP_MS : COMMENT_LOOKUP_CLOCK_SKEW_MS;
    const sinceMs = createdAt - lookupMs;
    return await retryTemporary(
      this.retries,
      async () => {
        const posted = mayExist
          ? await this.findPostedComment(
              (comment) =>
                comment.body?.includes(partId) === true || this.isUnrecordedPart(comment, text),
              sinceMs,
            )
          : Result.ok(undefined);
        if (posted.isErr()) return Result.err(posted.error);
        if (posted.value) return Result.ok(posted.value);
        if (this.retries.cancelled || this.opts?.mayStillWrite?.() === false)
          return Result.err(
            new SurfaceUnavailable({
              platform: "github",
              operation: "finish-output",
              message: "The answer stopped before all of it was posted",
            }),
          );
        mayExist = true;
        return await this.api.createComment(
          `${COMMENT_MARKER}\n${partId}\n${text}`,
          this.retries.fork(),
        );
      },
      (error) =>
        error._tag === "SurfaceUnavailable" && this.opts?.mayStillWrite?.() !== false ? 0 : null,
    );
  }

  async finish(): Promise<SurfaceOperationResult<SurfaceOutputResult>> {
    this.retries = new RetryBudget(this.opts?.retryClock);
    const replyPrefix = await this.replyPrefix();

    const text = `${replyPrefix}${this.text}`.trim();
    const longestMarker = partMarker("x".repeat(PART_KEY_MAX_CHARS));
    const capacity = 65_536 - `${COMMENT_MARKER}\n${longestMarker}\n`.length;
    for (const [index, chunk] of splitComment(text, capacity).entries()) {
      const part = `final:${index}`;
      const posted = this.messages.find(part)?.ref;
      if (posted) {
        this.created.push(posted);
        continue;
      }
      const res = await this.postComment(part, chunk);
      if (res.isErr()) return Result.err(res.error);
      const ref = this.refOf(res.value.id);
      this.messages.created(this.messages.claim(part).key, ref);
      this.created.push(ref);
    }
    return Result.ok({ created: this.created, last: this.created[this.created.length - 1]! });
  }

  /** During `finish`, no other comment follows the one that is on its way. */
  async abort(_reason?: string): Promise<SurfaceOperationResult<void>> {
    this.retries.cancel();
    for (const { key, ref } of this.messages.list()) if (!ref) this.messages.removed(key);
    return Result.ok(undefined);
  }
}
