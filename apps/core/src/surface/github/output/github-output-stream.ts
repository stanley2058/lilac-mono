import { Result } from "better-result";

import type { GithubSessionRef, MsgRef } from "../../types";
import type {
  SurfaceOperationResult,
  SurfaceOutputPart,
  SurfaceOutputPartDisposition,
  SurfaceOutputResult,
  SurfaceOutputStream,
} from "../../adapter";

import { markGithubAgentComment } from "../../../github/github-comment-marker";
import { githubReplyPrefix } from "../../../github/github-ids";
import { RetryBudget, retryTemporary, type RetryClock } from "../../../shared/retry-temporary";

const COMMENT_LOOKUP_CLOCK_SKEW_MS = 5 * 60 * 1_000;

/** GitHub trims a comment and may change its line endings. */
function comparableBody(body: string | undefined): string {
  return (body ?? "").replaceAll("\r\n", "\n").trim();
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

  constructor(
    private readonly sessionRef: GithubSessionRef,
    private readonly api: {
      createComment(body: string): Promise<SurfaceOperationResult<{ readonly id: number }>>;
      listCommentsSince(
        sinceMs: number,
      ): Promise<
        SurfaceOperationResult<readonly { readonly id: number; readonly body?: string }[]>
      >;
      resolveWebBaseUrl(): Promise<string>;
    },
    private readonly opts?: { replyTo?: MsgRef; retryClock?: RetryClock },
  ) {}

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

  private async findPostedComment(
    body: string,
    sinceMs: number,
  ): Promise<SurfaceOperationResult<{ readonly id: number } | undefined>> {
    const recent = await this.api.listCommentsSince(sinceMs);
    return recent.map((comments) =>
      comments.findLast(
        (comment) =>
          comparableBody(comment.body) === comparableBody(body) &&
          !this.created.some((ref) => ref.messageId === String(comment.id)),
      ),
    );
  }

  /** The API retries a rate limit. After any other failure, the comment may exist already. */
  private async postComment(
    body: string,
    retries: RetryBudget,
  ): Promise<SurfaceOperationResult<{ readonly id: number }>> {
    const sinceMs = Date.now() - COMMENT_LOOKUP_CLOCK_SKEW_MS;
    let mayExist = false;
    return await retryTemporary(
      retries,
      async () => {
        const posted = mayExist
          ? await this.findPostedComment(body, sinceMs)
          : Result.ok(undefined);
        if (posted.isErr()) return Result.err(posted.error);
        if (posted.value) return Result.ok(posted.value);
        mayExist = true;
        return await this.api.createComment(body);
      },
      (error) => (error._tag === "SurfaceUnavailable" ? 0 : null),
    );
  }

  async finish(): Promise<SurfaceOperationResult<SurfaceOutputResult>> {
    const replyPrefix = await this.replyPrefix();
    const retries = new RetryBudget(this.opts?.retryClock);

    const text = `${replyPrefix}${this.text}`.trim();
    const capacity = 65_536 - markGithubAgentComment("").length - 1;
    for (const chunk of splitComment(text, capacity)) {
      const res = await this.postComment(`${markGithubAgentComment("")}\n${chunk}`, retries);
      if (res.isErr()) return Result.err(res.error);
      const id = res.value.id;
      this.created.push({
        platform: "github",
        channelId: this.sessionRef.channelId,
        messageId: String(id),
      });
    }
    return Result.ok({ created: this.created, last: this.created[this.created.length - 1]! });
  }

  async abort(_reason?: string): Promise<SurfaceOperationResult<void>> {
    return Result.ok(undefined);
  }
}
