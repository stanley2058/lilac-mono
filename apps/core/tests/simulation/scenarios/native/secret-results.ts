import { createHash } from "node:crypto";
import type { PromptedCall } from "../../models/tools/prompt";
import { ASK_SECRET, cardOf, outcomeOf, type SecretOutcome } from "../../models/tools/plan-secrets";
import type { SecretAgent } from "../../models/tools/secret-agent";
import type { AskedCall } from "../../models/tools/steps";
import { commandOf } from "../core/tool-results";
import type { Check } from "../core/state";
import { EXPIRES_MS, type Card, type SecretCards } from "./secret-cards";
import type { SecretFile, SecretFiles } from "./secret-files";
import type { Attempt, SecretValues } from "./secret-values";
import type { NativeState } from "./state";

const DIGEST = /\b[0-9a-f]{64}\b/u;
const SLACK_MS = 1_000;
const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex");
const EMPTY = digestOf("");

/** What the agent hears of its requests, and what its commands find in the files. */
export class SecretResults implements Check {
  #prompts = 0;
  #runs = 0;
  #asked = 0;
  readonly #heard = new Set<string>();
  /** By call, the files that it names which had not expired when the agent asked for it. */
  readonly #usable = new Map<string, readonly SecretFile[]>();

  constructor(
    private readonly state: NativeState,
    private readonly agent: SecretAgent,
    private readonly cards: SecretCards,
    private readonly values: SecretValues,
    private readonly files: SecretFiles,
  ) {}

  #violation(invariant: string, operation: string, detail: string): never {
    return this.state.simulation.violation({ invariant, operation, detail });
  }

  check(): void {
    const { steps, prompts } = this.agent;
    for (const { tools, isRestricted } of steps.runs.slice(this.#runs)) {
      if (tools.includes(ASK_SECRET) !== isRestricted) continue;
      const has = isRestricted ? "restricted" : "trusted";
      this.#violation(
        "only-a-trusted-run-asks",
        has,
        `The tools of a ${has} run are ${tools.join()}`,
      );
    }
    this.#runs = steps.runs.length;
    for (const asked of [...steps.asked.values()].slice(this.#asked)) this.#follow(asked);
    this.#asked = steps.asked.size;
    for (const { calls } of prompts.slice(this.#prompts))
      for (const call of calls) this.#hear(call);
    this.#prompts = prompts.length;
  }

  #follow({ id, toolName, input }: AskedCall): void {
    if (toolName === ASK_SECRET) return this.cards.expect();
    const command = String(Reflect.get(input, "command"));
    const named = this.files.present.filter(({ name }) => command.includes(name));
    const expired = named.filter((file) => this.files.isExpired(file, SLACK_MS));
    if (command.includes("; cat "))
      this.values.areNamesShown ||= named.some(({ name }) => name.endsWith(".visible"));
    this.#usable.set(id, expired.length > 0 ? [] : named);
  }

  #hear(call: PromptedCall): void {
    const key = `${call.id}: ${call.output}`;
    if (this.#heard.has(key) || call.output === undefined || call.isInterrupted) return;
    this.#heard.add(key);
    if (call.toolName === ASK_SECRET) return this.#hearOutcome(call);
    if (call.toolName === "bash") this.#hearCommand(call);
  }

  #hearOutcome(call: PromptedCall): void {
    const outcome = outcomeOf(call);
    const cards = this.cards.labelled(cardOf(call.id));
    const { status } = outcome ?? {};
    if (!outcome) {
      // The conversation was taken back or is gone, or its database has failed.
      if (!cards.some(({ isThere }) => isThere)) return;
      return this.#violation("an-outcome-is-true", "failed", `${call.id} says ${call.output}`);
    }
    const [card, ...others] = cards;
    if (!card || others.length > 0)
      return this.#violation(
        "a-request-has-one-card",
        String(status),
        `${call.id} has ${cards.length} cards`,
      );
    const answer = this.#answerOf(card, outcome);
    if (answer) this.cards.requireRightful(answer);
    const isCaused = answer !== undefined || this.#endsWithoutAnswer(card, outcome);
    if (isCaused && (!card.isThere || card.state === status)) return;
    this.#violation(
      "an-outcome-is-true",
      outcome.status,
      `The agent hears ${call.output} of ${card.label}, whose card is ${card.state}`,
    );
  }

  /** The answer that has led to the outcome, one of the asked user if there is a choice. */
  #answerOf(card: Card, { status, files = {} }: SecretOutcome): Attempt | undefined {
    const kind = { saved: "save", declined: "decline" }[String(status)];
    const names = card.fields.map(({ name }) => name);
    if (Object.keys(files).some((name) => !names.includes(name))) return undefined;
    const contentOf = (name: string) => this.files.named(files[name] ?? "")?.content ?? "";
    const isIn = ({ values }: Attempt) =>
      names.every((name) => contentOf(name) === (values[name] ?? ""));
    const answers = this.values
      .attemptsFor(card.id)
      .filter((one) => one.kind === kind && one.reply !== "refused")
      .filter((one) => kind === "decline" || isIn(one));
    return answers.find(({ by }) => by === card.respondentId) ?? answers[0];
  }

  #endsWithoutAnswer(card: Card, { status }: SecretOutcome): boolean {
    if (status === "cancelled") return true;
    const age = this.state.simulation.now - card.seenAt;
    return status === "expired" && age >= EXPIRES_MS - SLACK_MS;
  }

  #hearCommand({ id, output }: PromptedCall): void {
    const { input } = this.agent.steps.asked.get(id) ?? {};
    const command = String(input && Reflect.get(input, "command"));
    const usable = this.#usable.get(id);
    const result = commandOf(output!);
    const isUse = /; (?:sha256sum|curl) /u.test(command);
    if (!isUse || !usable || !result || result.executionError) return;
    const found = DIGEST.exec(result.stdout)?.[0] ?? EMPTY;
    const [file] = usable;
    if (found === (file ? digestOf(file.content) : EMPTY)) return;
    this.#violation(
      "a-command-finds-what-has-not-expired",
      file ? "missing" : "expired",
      `${id} gives ${output} for a file that ${file ? "has not expired" : "is no longer there"}`,
    );
  }
}
