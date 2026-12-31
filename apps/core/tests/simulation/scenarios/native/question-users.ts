import type { NativeQuestion } from "@stanley2058/lilac-client-protocol";
import path from "node:path";
import type { Domain } from "../../engine/decisions";
import type { ClientSession } from "../../models/native-client";
import type { SimulatedQuestions } from "../../models/questions";
import { StoredRows } from "../../models/sqlite-rows";
import { DATABASES } from "../../native-production";
import type { Scene } from "../client/scene";
import type { Check } from "../core/state";
import type { NativeState } from "./state";

const DECISIONS: Domain = ["replies", "dismisses", "waits"];
const DELAYS: Domain = [1_000, 0, 20_000, 100_000];
const TRIES_AGAIN_MS = 3_000;
const MOST_TRIES = 10;

type StoredQuestion = { readonly threadId: string; readonly turnId: string } & {
  readonly question: NativeQuestion;
};

/** The users whom the model asks. They answer with a message, close the question, or leave it as it is. */
export class QuestionUsers implements Check {
  readonly #rows: StoredRows;
  readonly #seen = new Set<string>();
  /** The questions that users leave for later. */
  readonly #later: string[] = [];
  /** By question, the text of the reply. */
  readonly #replies = new Map<string, string>();
  #isHurried = false;
  #news = 0;
  #known: readonly StoredQuestion[] = [];

  constructor(
    private readonly state: NativeState,
    private readonly questions: SimulatedQuestions,
    private readonly scene: () => Scene,
  ) {
    const file = path.join(state.directory, DATABASES.native);
    this.#rows = new StoredRows(state.simulation, file, "native_records");
  }

  /** The questions in the history that is left. */
  stored(): readonly StoredQuestion[] {
    const rows = this.#rows.read<{ threadId: string; turnId: string; question: string }>(
      `SELECT turn.thread_id AS threadId, turn.id AS turnId, json_extract(part.value, '$.data') AS question
       FROM native_records AS turn,
         json_each(json_extract(turn.data_json, '$.value.messages')) AS message,
         json_each(json_extract(message.value, '$.parts')) AS part
       WHERE turn.kind = 'turn' AND json_extract(part.value, '$.type') = 'data-question'
       ORDER BY turn.position`,
    );
    return rows
      .filter(({ threadId }) => !this.state.history.thread(threadId).deleted)
      .map((row) => ({ ...row, question: JSON.parse(row.question) as NativeQuestion }));
  }

  /** A run that waits for its user has as much time as that takes. */
  get isAwaited(): boolean {
    return this.#known.some(
      ({ question }) => question.mode === "sync" && question.view.state === "pending",
    );
  }

  /** After the faults, a question holds up nobody any more. */
  hurry(): void {
    this.#isHurried = true;
    for (const name of this.#later.splice(0)) this.#act(name, "replies", 0);
  }

  look(): void {
    this.#known = this.questions.asked.size > 0 ? this.stored() : [];
  }

  check(): void {
    const { simulation } = this.state;
    const counts = Map.groupBy(this.#known, ({ question }) => nameOf(question));
    for (const [name, same] of counts) {
      if (same.length > 1)
        simulation.violation({
          invariant: "a-question-is-shown-once",
          operation: same[0]!.question.mode,
          detail: `${name} is in the history ${same.length} times`,
        });
      if (this.#seen.has(name) || same[0]!.question.view.state !== "pending") continue;
      this.#seen.add(name);
      const decision = String(simulation.choose(`answers:${name}`, DECISIONS));
      if (decision === "waits" && !this.#isHurried) this.#later.push(name);
      else this.#act(name, decision, Number(simulation.choose(`question:waits(${name})`, DELAYS)));
    }
    this.#requireTrueAnswers();
  }

  #requireTrueAnswers(): void {
    for (const { name, answers, status } of this.questions.news.slice(this.#news)) {
      this.#news += 1;
      if (status !== "answered") continue;
      const answer = answers?.[0]?.answer;
      if (answer?.kind === "message" && answer.text === this.#replies.get(name)) continue;
      this.state.simulation.violation({
        invariant: "an-answer-reaches-the-model",
        operation: "sync",
        detail: `The model reads ${JSON.stringify(answer)} for ${name}, but its user wrote ${this.#replies.get(name)}`,
      });
    }
  }

  /** Once nothing runs any more, nothing waits for an answer. */
  requireEnds(): void {
    if (!this.isAwaited) return;
    this.state.simulation.violation({
      invariant: "a-question-ends-with-its-run",
      operation: "sync",
      detail: "A question still waits for an answer, although its run is over",
    });
  }

  #act(name: string, decision: string, delay: number, tries = 1): void {
    const { simulation } = this.state;
    simulation.schedule({
      id: simulation.uniqueId(`somebody ${decision} to ${name}`),
      at: simulation.now + delay,
      owner: undefined,
      run: () => {
        const scene = this.scene();
        const session = scene.live.find(
          (one) => one.client?.connectionState === "online" && !scene.isFrozen(one),
        );
        const again = (): void => {
          if (tries < MOST_TRIES) this.#act(name, decision, TRIES_AGAIN_MS, tries + 1);
        };
        if (!session) return again();
        scene.act(session, `${decision} to ${name}`, async () => {
          const outcome = await this.#answer(session, name, decision).catch(() => "no reply");
          if (outcome === "no reply") again();
          return outcome;
        });
      },
    });
  }

  async #answer(session: ClientSession, name: string, decision: string): Promise<string> {
    const found = this.#known.find(({ question }) => nameOf(question) === name);
    if (!found) return "it is gone";
    const { threadId } = found;
    const { rpc } = session.client!;
    if (!rpc) return "no reply";
    const pending = await rpc.questions.pending({ threadId });
    const question = pending.find((one) => nameOf(one) === name);
    if (question?.view.state !== "pending") return "it has ended";
    const { questionCallId: messageId, historyGeneration, view } = question;
    const reply = { messageId, token: view.prompt.customToken };
    if (decision === "dismisses") {
      await rpc.questions.dismiss({ threadId, historyGeneration, ...reply });
      return "dismissed";
    }
    const text = `ask-${name.replace("question-", "reply")}`;
    const commandId = session.generation.uuid();
    this.#replies.set(name, text);
    const sent = this.scene().record.sends(text, commandId, "followup");
    return session.send(
      {
        threadId,
        commandId,
        historyGeneration,
        text,
        mode: "followup",
        attachmentIds: [],
        skillIds: [],
        questionReply: reply,
      },
      (outcome) => sent.outcomes.push(outcome),
    );
  }

  close(): void {
    this.#rows.close();
  }
}

/** Only the first of several questions at once has the name of the call. */
function nameOf({ prompts, view }: NativeQuestion): string {
  const header = prompts?.[0]?.header ?? (view.state === "pending" ? view.prompt.header : "");
  return header.split(".")[0]!;
}
