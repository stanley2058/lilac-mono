import type { Post, SimulatedPosts } from "../../models/native-posts";
import { isLeftActive } from "../client/known-faults";
import type { Check } from "../core/state";
import type { NativeState } from "./state";

/** What a tool writes into a conversation is there once, and not before its request has ended if Core holds it back. */
export class PostChecks implements Check {
  /** By post, how often its conversation was rewound when it was sent. */
  readonly #generations = new Map<Post, number>();

  constructor(
    private readonly state: NativeState,
    private readonly posts: SimulatedPosts,
  ) {}

  #violation(operation: string, detail: string): never {
    return this.state.simulation.violation({
      invariant: "a-post-is-stored-once",
      operation,
      detail,
    });
  }

  #isGone({ threadId }: Post): boolean {
    return this.state.history.thread(threadId).deleted;
  }

  #copiesOf({ text, threadId }: Post): number {
    return this.state.history
      .latest(threadId)
      .turns.flatMap(({ messages }) => [...messages.values()])
      .filter((message) => message === `assistant: ${text}`).length;
  }

  check(): void {
    const { history, requests } = this.state;
    for (const post of this.posts.posts) {
      if (!this.#generations.has(post))
        this.#generations.set(post, history.thread(post.threadId).historyGeneration);
      if (this.#isGone(post)) continue;
      const copies = this.#copiesOf(post);
      if (copies > 1) this.#violation("more", `"${post.text}" is there ${copies} times`);
      if (copies > 0 && post.isHeld && !requests.get(post.deliveryId)?.outcome)
        this.#violation("too early", `"${post.text}" is there before its request has ended`);
      if (copies > 0 && post.result === "refused")
        this.#violation("refused", `"${post.text}" is there, but its tool says that it is not`);
    }
  }

  /**
   * Once nothing waits any more. A rewind takes a post away with what is around it, and one that is held back waits like
   * the messages of users.
   */
  missing(): readonly string[] {
    return this.posts.posts
      .filter((post) => post.result === "sent" || post.result === "queued")
      .filter((post) => !this.#isGone(post) && this.#copiesOf(post) === 0)
      .filter(({ isHeld, threadId }) => !isHeld || !isLeftActive(this.state.history, threadId))
      .filter(
        (post) =>
          this.state.history.thread(post.threadId).historyGeneration ===
          this.#generations.get(post),
      )
      .map(({ text }) => `"${text}" is not in its conversation`);
  }
}
