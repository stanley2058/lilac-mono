import type { CoreAcceptedRequestWork } from "@stanley2058/lilac-request-delivery";
import path from "node:path";
import type { SimulatedBlobs } from "../../models/blob-store";
import type { Parameters } from "../../engine/run-case";
import type { ClockReading, Generation, Simulation } from "../../engine/simulation";
import type { SimulatedChat } from "../../models/chat";
import type { SimulatedProcesses } from "../../models/child-processes";
import { REQUEST_DB, TRANSCRIPT_DB, WORKFLOW_DB, type SimulatedCore } from "../../models/core";
import type { CoreSettings } from "../../models/core-settings";
import type { Safety } from "../../models/tools/safety";
import type { ModelCall, SimulatedModel } from "../../models/language-model";
import type { LogEntry } from "../../models/logs";
import type { SimulatedRedis } from "../../models/redis";
import type { CommandHost } from "../../models/runner/process";
import type { RedisKeyspace } from "../../models/redis-commands";
import { compareStreamIds, parseStreamId, type StreamEntry } from "../../models/redis-streams";
import { StoredRows } from "../../models/sqlite-rows";
import type { Arrival } from "./reception";
import type { QuestionRow } from "./question-checks";

export type Outcome = { readonly kind: string; readonly code?: string };

export type Row = {
  readonly id: string;
  readonly requestId: string;
  readonly streamId: string | null;
  readonly state: "prepared" | "accepted" | "terminal";
  readonly outcome: string | null;
  readonly terminalAt: number | null;
  /** 1 from the moment the runner begins to write the last output of the request. */
  readonly writing: number;
};

export type RunRow = {
  readonly state: string;
  readonly result: string | null;
  readonly detail: string | null;
};

export type ConsumedReply = {
  readonly channel: string;
  readonly message: string;
  readonly run: string;
};

/** What a user has written. */
export type Message = {
  readonly name: string;
  readonly channel: string;
  readonly id: string;
  /** The bot has to answer it. */
  readonly addressed: boolean;
  /** It ends what the bot does in its channel. */
  readonly interrupts: boolean;
  readonly writtenAt: number;
  /** The same by the wall clock, which goes on while the machine sleeps. */
  readonly sentAt: number;
  /** The message that it replies to, mostly an answer. */
  readonly replyTo: string | undefined;
  readonly user: string;
  /** The life of Core at that time. */
  readonly core: Generation | undefined;
};

/** The last text that the runner has published for a request. The relay shows it in the chat. */
export type Output = {
  /** The delivery whose run has published it. Nothing for a request that intake could not take in. */
  readonly id: string | undefined;
  readonly run: number | undefined;
  readonly text: string;
  readonly at: number;
};

/** Older runs can publish after their successors. Intake errors have no run. */
export function latestOutput(outputs: readonly Output[], delivery?: string): Output | undefined {
  let latest: Output | undefined;
  let newestRun = 0;
  for (const output of outputs) {
    if (delivery !== undefined && output.id !== delivery) continue;
    if (output.run !== undefined && output.run < newestRun) continue;
    newestRun = output.run ?? newestRun;
    latest = output;
  }
  return latest;
}

/** What the router made of messages. */
export type Request = {
  /** The ID of the delivery. */
  readonly id: string;
  readonly requestId: string;
  readonly channel: string;
  readonly queue: string;
  /** What Core took the mode of the channel for when it made the prompt. */
  readonly mode: string | undefined;
  readonly recordedAt: number;
  /** The clock of Core at acceptance. A prepared delivery can wait before it joins the queue. */
  accepted?: { generation: Generation | undefined; clock: ClockReading };
  /** The messages that it is about, without the ones that are there for context. */
  readonly inputs: readonly string[];
  /** All messages of users that its prompt has. */
  readonly names: ReadonlySet<string>;
  /** What its prompt has of users. */
  readonly texts: readonly string[];
  outcome: Outcome | undefined;
  endedAt: number | undefined;
  /** The same in the time of the world, in which days can pass at once. */
  endedOn: number | undefined;
  /** Core's recorded terminal time, including host clock jumps. */
  terminalAt?: number;
  /** The life of Core that wrote the last output. */
  writer: Generation | undefined;
  /** When the journal first held a terminal outcome, even if delivery was still pending. */
  writingOn?: number;
};

export type Cancel = {
  /** The run that it was meant for. */
  readonly deliveryId: string | undefined;
  /** The interaction that tells whether a reply without a button still controls the run. */
  readonly menu?: string;
  readonly at: number;
  readonly core: Generation;
};

/** What the checks of a run have to know, whichever surface its request came from. */
export type RunRequest = Pick<
  Request,
  "id" | "requestId" | "channel" | "queue" | "inputs" | "texts" | "outcome" | "endedAt" | "endedOn"
>;
export type RunState = Pick<
  CoreState,
  "simulation" | "model" | "redis" | "logs" | "records" | "core" | "live"
> & { readonly requests: ReadonlyMap<string, RunRequest> };

export type JobState = RunState &
  Pick<CoreState, "directory" | "hasTranscript"> & {
    /** By the ID of the request, what its users have ended. */
    readonly cancelled: { has(requestId: string): boolean };
    /** Whether some request of any session has no end yet. */
    readonly isBusy: boolean;
    /** Whether a user has stopped the message that was to tell of this job. The next run of the session tells of it. */
    isWakeStopped?(job: string): boolean;
    /** Whether the run failed that Core began to tell of this job. */
    hasFailedWake?(job: string): boolean;
    /** Whether the message that a wake answers is gone. The web client deletes no single message. */
    isDeleted?(message: string): boolean;
    /** The deliveries whose stored request is damaged. */
    readonly unreadable?: ReadonlySet<string>;
  };

/** What the checks of tools, subagents and workflows have to know besides. */
export type WorkState = JobState &
  Pick<CoreState, "parameters" | "stopped" | "blobs"> & {
    readonly requests: ReadonlyMap<string, RunRequest>;
    rows(): readonly Pick<Row, "id" | "requestId" | "streamId" | "state">[];
    isGivenUp(row: Pick<Row, "streamId">): boolean;
    mayFail(request: RunRequest): boolean;
    /** What reports call the one with this ID. */
    named(id: string): string;
  };

/** Looks at the system after each event. */
export interface Check {
  check(): void;
}

type Published = {
  readonly entries: readonly StreamEntry[] | undefined;
  readonly events: readonly StreamEntry[];
  readonly outputs: readonly Output[];
};

/** What a case knows of its Core: what users wrote, what became of it, and what its databases hold. */
export class CoreState {
  readonly messages = new Map<number, Message>();
  /** By the ID of the delivery. */
  readonly requests = new Map<string, Request>();
  questionRows?: () => readonly QuestionRow[];
  /** What users cancelled, by the ID of the request. */
  readonly cancelled = new Map<string, Cancel>();
  readonly logs: LogEntry[] = [];
  readonly recoveredSafety = new Map<Generation, Map<string, CoreAcceptedRequestWork>>();
  /** The messages that are in a request, as its subject or for context. */
  readonly routed = new Set<string>();
  /** The messages that Core has recorded as what a request answers. */
  readonly recorded = new Set<string>();
  /** The messages that the gate of the router has refused. */
  readonly refused = new Set<string>();
  /** The messages that the model has decided not to answer. */
  readonly unanswered = new Set<string>();
  /** The requests whose agent has said nothing yet, to wait for its subagents. */
  readonly waiting = new Set<string>();
  /** The messages that a workflow has taken as the reply that it waits for. */
  readonly consumed = new Set<string>();
  /** The requests of whose answer a user has deleted a message. */
  readonly damaged = new Set<string>();
  /** The requests that a user has cancelled before Core had made them. */
  readonly cancelledEarly = new Set<string>();
  /** The messages that a user has deleted while the router could still wait with them. */
  readonly deletedEarly = new Set<string>();
  /** The requests of whose output Redis has lost something, or the notice that it begins. */
  readonly lostOutputs = new Set<string>();
  /** The deliveries whose stored request somebody has damaged while Core was down. */
  unreadable: ReadonlySet<string> = new Set();
  /** The entries that Redis no longer delivers. */
  readonly interrupted = new Set<string>();
  /** The requests whose answers Core has moved below another message, or is about to. */
  readonly moved = new Set<string>();
  /** By message, how far it has come. */
  readonly arrivals = new Map<string, Arrival>();
  /** The blob storage, once the case has one. */
  blobs: SimulatedBlobs | undefined;
  /** The processes of the jobs, once the case has some. */
  processes: SimulatedProcesses | undefined;
  /** Where the agent runs its commands, once it has the tools of Core. */
  host: CommandHost | undefined;
  /** Whether the model of this request has given Core a reason to fail it. */
  mayFail: (request: Request) => boolean = () => false;
  /** The configuration, if it is a file that somebody edits. */
  settings: CoreSettings | undefined;
  /** What the configuration first says of the safety mode of each channel. */
  safety: Safety = {};
  /** The present or last life of Core, whether it has started or not. */
  core: Generation | undefined;
  /** The last life of Core that has started. */
  live: SimulatedCore | undefined;
  /** The lives of Core that began to stop, and whether somebody asked for it or an error did. */
  readonly stopping = new Map<Generation, { readonly at: number; readonly isOrderly: boolean }>();
  /** Those that stopped in order. */
  readonly stopped = new Set<Generation>();
  /** Those that ran out of time while they stopped, and until when something had troubled them. */
  readonly cutOff = new Map<Generation, number>();
  /** Those that wait for an answer of the blob storage that never comes. */
  readonly hung = new Set<Generation>();
  /** The subscriptions that ended with an error, apart from those of single requests. */
  readonly ended: Array<{
    readonly generation: Generation;
    readonly topic: string;
    readonly at: number;
  }> = [];
  /** What the watchdog has ended Core for. */
  readonly unhealthy: Array<{ generation: Generation; checks: string; at: number }> = [];
  /** By topic, the output that Redis had before days passed or a restart cost it writes. */
  readonly #expired = new Map<string, readonly StreamEntry[]>();
  /** By topic, what a request has published as of the entries that Redis has now. */
  readonly #published = new Map<string, Published>();
  readonly #outputs = new WeakMap<StreamEntry, Output>();
  readonly #cutNotices = new Map<string, string>();
  #rows: { readonly stored: readonly Row[]; readonly named: readonly Row[] } | undefined;
  readonly records: StoredRows;
  readonly workflows: StoredRows;
  readonly #transcripts: StoredRows;
  readonly #discord: StoredRows;

  constructor(
    readonly simulation: Simulation,
    readonly parameters: Parameters,
    readonly chat: SimulatedChat,
    readonly model: SimulatedModel,
    readonly redis: SimulatedRedis,
    readonly directory: string,
  ) {
    const stored = (file: string, table: string): StoredRows =>
      new StoredRows(simulation, path.join(directory, file), table);
    chat.server.onChange(() => (this.#rows = undefined));
    redis.onRestart(({ before }) => this.#noteLostOutputs(before));
    this.records = stored(REQUEST_DB, "agent_run_wal_events");
    this.workflows = stored(WORKFLOW_DB, "workflow_schema_migrations");
    this.#transcripts = stored(TRANSCRIPT_DB, "request_transcripts");
    this.#discord = stored("discord-surface.db", "discord_sessions");
  }

  noteRecoveredSafety(generation: Generation, work: CoreAcceptedRequestWork): void {
    const records = this.recoveredSafety.get(generation) ?? new Map();
    records.set(work.requestDeliveryId, work);
    this.recoveredSafety.set(generation, records);
  }

  hasDiscordSession(sessionId: string): boolean {
    return (
      this.#discord.read("SELECT 1 FROM discord_sessions WHERE channel_id = ?", sessionId).length >
      0
    );
  }

  /** Discord can fail requests without a disturbance of the simulation. */
  get troubledUntil(): number {
    return Math.max(this.simulation.disturbedUntil, this.chat.rest.troubledUntil);
  }

  named(id: string): string {
    return this.chat.named(id);
  }

  messageNamed(name: string): Message | undefined {
    const [, index] = /message-(\d+)$/u.exec(name) ?? [];
    return index === undefined ? undefined : this.messages.get(Number(index));
  }

  /** Whether the bot reads all messages of a channel, and not only those for it. */
  get isActive(): boolean {
    return this.parameters.mode !== "mention" || this.settings?.current.routing === "active";
  }

  get isBusy(): boolean {
    return this.rows().some(({ state }) => state !== "terminal");
  }

  /** Whether Core has an answer whose end it may still have to show. */
  get hasUnsettledAnswer(): boolean {
    if (!this.records.has("answer_runs")) return false;
    const unsettled = "SELECT 1 FROM answer_runs WHERE settled_run < run LIMIT 1";
    return this.records.read(unsettled).length > 0;
  }

  /** Per request, whether Core still comes back to its answer. */
  answerRuns(): readonly { readonly requestId: string; readonly isSettled: number }[] {
    if (!this.records.has("answer_runs")) return [];
    return this.records.read(
      "SELECT request_id AS requestId, settled_run >= run AS isSettled FROM answer_runs",
    );
  }

  /** A cut notice is sent outside the output stream, without a reply target. Its link can expire. */
  requestOfCutNotice(id: string): string | undefined {
    const known = this.#cutNotices.get(id);
    if (known || !this.records.has("answer_messages")) return known;
    const [owner] = this.records.read<{ requestId: string }>(
      "SELECT request_id AS requestId FROM answer_messages WHERE message_id = ? AND part = 'failure'",
      this.chat.server.idOf(id),
    );
    if (!owner) return undefined;
    const requestId = this.chat.named(owner.requestId);
    this.#cutNotices.set(id, requestId);
    return requestId;
  }

  /** Every request that Core has stored, as far as its records still exist. */
  rows(): readonly Row[] {
    const isWriting = this.records.has("agent_run_wal_heads")
      ? `EXISTS (
           SELECT 1 FROM agent_run_wal_heads AS head
           WHERE head.request_delivery_id = record.request_delivery_id AND head.state = 'terminal'
         )`
      : "FALSE";
    const stored = this.records.read<Row>(
      `SELECT request_delivery_id AS id, request_id AS requestId, publication_stream_id AS streamId, state, terminal_outcome_json AS outcome,
         terminal_at AS terminalAt, state = 'terminal' OR ${isWriting} AS writing
       FROM request_delivery_records AS record ORDER BY created_at, request_delivery_id`,
    );
    // Rows that nobody has changed are the same array.
    if (this.#rows?.stored !== stored) {
      const named = stored.map((row) => ({ ...row, requestId: this.chat.named(row.requestId) }));
      this.#rows = { stored, named };
    }
    return this.#rows.named;
  }

  /** Whether Core has stored what a run said in the channel. */
  hasTranscript(channel: string): boolean {
    return this.#transcripts
      .read<{ readonly session: string }>(
        `SELECT DISTINCT session_id AS session FROM request_transcripts`,
      )
      .some(({ session }) => this.chat.named(session) === channel);
  }

  /** Whether Core still has what a run of the request said. It keeps that for a month. */
  hasTranscriptOf(requestId: string): boolean {
    const sql = `SELECT 1 FROM request_transcripts WHERE request_id = ?`;
    return this.#transcripts.read(sql, this.chat.withIds(requestId)).length > 0;
  }

  isDeleted(message: string): boolean {
    return this.chat.server.find(message) === undefined;
  }

  /** By the IDs of Discord, the messages that workflows have taken, and the run that each one is counted for. */
  consumedReplies(): readonly ConsumedReply[] {
    return this.workflows.read<ConsumedReply>(
      `SELECT channel_id AS channel, message_id AS message, run_id AS run FROM workflow_adapter_event_suppressions
       WHERE run_id IN (SELECT run_id FROM workflow_runs) ORDER BY created_at, message_id`,
    );
  }

  workflowRun(name: string): RunRow | undefined {
    const [run] = this.workflows.read<RunRow>(
      `SELECT state, result_json AS result, terminal_detail AS detail FROM workflow_runs WHERE run_id = ?`,
      name,
    );
    return run;
  }

  /** Redis keeps an output for a day, and can lose the last ones. What it told Core before that stays true. */
  keepOutputs(keyspace = this.redis.keyspace): void {
    // Intake can publish a notice under an ID with no request of its own.
    const prefix = this.redis.streamKey("out.req.");
    for (const key of keyspace.keys()) {
      if (!key.startsWith(prefix) || keyspace.typeOf(key) !== "stream") continue;
      const topic = `out.req.${key.slice(prefix.length)}`;
      const entries = keyspace.stream(key)!.entries;
      this.#expired.set(topic, this.#withExpired(topic, entries));
    }
    this.#published.clear();
  }

  #noteLostOutputs(before: RedisKeyspace): void {
    this.keepOutputs(before);
    const present = new Set(this.redis.streams.get("evt.request")?.map(({ id }) => id));
    for (const { fields, id } of before.stream(this.redis.streamKey("evt.request"))?.entries ?? [])
      if (fields.type === "evt.request.reply" && !present.has(id))
        this.lostOutputs.add(this.chat.named(fields.key!));
    for (const { requestId } of this.requests.values()) {
      const topic = `out.req.${this.chat.withIds(requestId)}`;
      const kept = this.redis.streams.get(topic)?.length ?? 0;
      const had = before.stream(this.redis.streamKey(topic))?.entries.length ?? 0;
      if (kept < had) this.lostOutputs.add(requestId);
    }
  }

  #withExpired(topic: string, entries: readonly StreamEntry[]): readonly StreamEntry[] {
    const expired = this.#expired.get(topic);
    if (!expired) return entries;
    const present = new Set(entries.map(({ id }) => id));
    return [...expired.filter(({ id }) => !present.has(id)), ...entries].toSorted((left, right) =>
      compareStreamIds(parseStreamId(left.id), parseStreamId(right.id)),
    );
  }

  /** In the order in which Redis has them. A run that is repeated can publish its text again. */
  outputEvents(requestId: string): readonly StreamEntry[] {
    return this.#publishedBy(requestId).events;
  }

  outputsOf(requestId: string): readonly Output[] {
    return this.#publishedBy(requestId).outputs;
  }

  #publishedBy(requestId: string): Published {
    const topic = `out.req.${this.chat.withIds(requestId)}`;
    const entries = this.redis.streams.get(topic);
    const known = this.#published.get(topic);
    // Redis has another array after each change.
    if (known && known.entries === entries) return known;
    const events = this.#withExpired(topic, entries ?? []);
    const outputs = events
      .filter(({ fields }) => fields.type === "evt.agent.output.response.text")
      .map((entry) => this.#outputIn(entry));
    const published = { entries, events, outputs };
    this.#published.set(topic, published);
    return published;
  }

  #outputIn(entry: StreamEntry): Output {
    const known = this.#outputs.get(entry);
    if (known) return known;
    const { fields } = entry;
    const { json } = JSON.parse(fields.data!) as { json: { run?: number; finalText: string } };
    const output = {
      id: (JSON.parse(fields.headers!) as { json: Record<string, string> }).json
        .request_delivery_id,
      run: json.run,
      text: json.finalText,
      at: Number(fields.ts),
    };
    this.#outputs.set(entry, output);
    return output;
  }

  /** The names of the files that the tools of the request have sent, each upload once. */
  filesOf(requestId: string): readonly string[] {
    const names = this.#sentFiles(requestId, "").map((data) => {
      const { json } = JSON.parse(data) as {
        json: { blob: { objectId: string }; filename: string };
      };
      return [json.blob.objectId, json.filename] as const;
    });
    return [...new Map(names).values()];
  }

  /** Whether the blob storage does not have a file that the request has sent. */
  hasLostFile(requestId: string, file: string): boolean {
    return this.#sentFiles(requestId, file).some((data) => {
      const { json } = JSON.parse(data) as { json: { blob: { objectId: string } } };
      return this.blobs?.isLost(json.blob.objectId) === true;
    });
  }

  #sentFiles(requestId: string, file: string): readonly string[] {
    return this.outputEvents(requestId)
      .filter(({ fields }) => fields.type === "evt.agent.output.response.binary")
      .map(({ fields }) => fields.data!)
      .filter((data) => data.includes(file));
  }

  /** When the runner says that it began to answer, once for each time. */
  repliesTo(requestId: string): readonly number[] {
    const key = this.chat.withIds(requestId);
    return (this.redis.streams.get("evt.request") ?? [])
      .filter(({ fields }) => fields.type === "evt.request.reply" && fields.key === key)
      .map(({ fields }) => Number(fields.ts));
  }

  readBy(name: string): readonly ModelCall[] {
    return this.model.calls.filter((call) => call.inputs.includes(name));
  }

  /** Whether Discord has refused the notice too with which Core gives up on a message. */
  isUntold(id: string): boolean {
    return this.logs.some(
      ({ message, context }) =>
        message === "failed to report an unanswered message" &&
        this.chat.named(String(context.messageId)) === id,
    );
  }

  /** Core gives up on a request after five deliveries, and asks its user to send it again. */
  isGivenUp({ streamId }: Pick<Row, "streamId">): boolean {
    return streamId !== null && this.interrupted.has(streamId);
  }

  close(): void {
    this.records.close();
    this.workflows.close();
    this.#transcripts.close();
    this.#discord.close();
  }
}

/** Whether the model of one of these agents has left it nothing but to fail. */
export function isLeftByItsModel(
  state: Pick<WorkState, "requests" | "mayFail">,
  agents: readonly string[],
): boolean {
  return [...state.requests.values()].some(
    (request) => agents.includes(request.requestId) && state.mayFail(request),
  );
}
