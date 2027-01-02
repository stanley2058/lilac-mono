import type { CorePreparedRequestEnvelope } from "@stanley2058/lilac-request-delivery";
import path from "node:path";
import type { Parameters } from "../../engine/run-case";
import type { ClockReading, Generation, Simulation } from "../../engine/simulation";
import type { SimulatedBlobs } from "../../models/blob-store";
import type { SimulatedCore } from "../../models/core-base";
import { namesIn, type SimulatedModel } from "../../models/language-model";
import type { LogEntry } from "../../models/logs";
import type { AuthoritativeHistory, StoredInput } from "../../models/native-history";
import { hasUnreadOutput, NATIVE_OUTPUT, type StoredOutput } from "../../models/native-output";
import { NATIVE_REQUEST_DB } from "../../models/native-pipeline";
import type { SimulatedRedis } from "../../models/redis";
import type { RedisKeyspace } from "../../models/redis-commands";
import { StoredRows } from "../../models/sqlite-rows";
import { DATABASES } from "../../native-production";
import type { LifeState } from "../core/life";
import type { Outcome, RunRequest, WorkState } from "../core/state";

type Row = {
  readonly id: string;
  readonly requestId: string;
  readonly state: "prepared" | "accepted" | "terminal";
  readonly outcome: string | null;
  readonly streamId: string | null;
};

/** As superjson writes it. */
type StoredEnvelope = { readonly json: CorePreparedRequestEnvelope };

const LIFECYCLE = "evt.request";
/** The outcome of a message whose run has begun with a steer. */
const JOINED = "coalesced-into-active-run";

/** One request that Core has stored, from its first record to its end. */
export type Request = {
  /** The ID of the delivery. */
  readonly id: string;
  readonly requestId: string;
  /** The message of a user or of Core that it brings. The agents of workflows have none. */
  readonly inputId: string | undefined;
  /** What its conversation is called in reports. */
  readonly channel: string;
  readonly queue: string;
  /** What it brings, and the names that this has. Core writes some of them itself. */
  readonly texts: readonly string[];
  readonly inputs: readonly string[];
  accepted?: { generation: Generation | undefined; clock: ClockReading; on: number };
  readonly recordedAt: number;
  state: Row["state"];
  streamId: string | null;
  outcome: Outcome | undefined;
  endedBy: Generation | undefined;
  endedAt: number | undefined;
  /** The same in the time of the world, in which a clock can jump. */
  endedOn: number | undefined;
};

/** What a case knows of its Core, besides the history that the clients see. */
export class NativeState implements LifeState, WorkState {
  readonly logs: LogEntry[] = [];
  core: Generation | undefined;
  live: SimulatedCore | undefined;
  readonly stopping: LifeState["stopping"] = new Map();
  readonly stopped = new Set<Generation>();
  readonly cutOff = new Map<Generation, number>();
  readonly hung = new Set<Generation>();
  readonly unhealthy: LifeState["unhealthy"] = [];
  /** The entries that Redis no longer delivers. */
  readonly interrupted = new Set<string>();
  /** By the ID of the delivery, in the order of their records. */
  readonly requests = new Map<string, Request>();
  /** The runs of whose output Redis has lost something. */
  readonly lostOutputs = new Set<string>();
  /** The blob storage, once the case has one. */
  blobs: SimulatedBlobs | undefined;
  /** Whether the model of this request has given Core a reason to fail it. */
  mayFail: (request: RunRequest) => boolean = () => false;
  readonly records: StoredRows;
  readonly #transcripts: StoredRows;
  #version = -1;

  constructor(
    readonly simulation: Simulation,
    readonly parameters: Parameters,
    readonly model: SimulatedModel,
    readonly redis: SimulatedRedis,
    readonly history: AuthoritativeHistory,
    readonly directory: string,
  ) {
    const stored = (file: string, table: string): StoredRows =>
      new StoredRows(simulation, path.join(directory, file), table);
    this.records = stored(NATIVE_REQUEST_DB, "agent_run_wal_events");
    this.#transcripts = stored(DATABASES.transcripts, "request_transcripts");
    redis.onRestart(({ before }) => {
      this.#noteLostOutputs(before);
    });
  }

  /** Whether this request is of the native surface. A Core can have others too. */
  protected owns(_deliveryId: string): boolean {
    return true;
  }

  get troubledUntil(): number {
    return this.simulation.disturbedUntil;
  }

  /** The requests that have no end yet. */
  get open(): readonly Request[] {
    return [...this.requests.values()].filter(({ state }) => state !== "terminal");
  }

  get isBusy(): boolean {
    return this.open.length > 0;
  }

  /** Core names its requests and sessions itself, as far as they are not random. */
  named(id: string): string {
    return id;
  }

  rows(): readonly Request[] {
    return [...this.requests.values()];
  }

  readonly cancelled = {
    has: (requestId: string): boolean =>
      [...this.requests.values()].some(
        (request) => request.requestId === requestId && request.outcome?.kind === "cancelled",
      ),
  };

  /** Whether Core has stored what a run said in the conversation. */
  hasTranscript(channel: string): boolean {
    const sql = "SELECT 1 FROM request_transcripts WHERE session_id = ? LIMIT 1";
    return this.#transcripts.read(sql, channel).length > 0;
  }

  isWakeStopped(job: string): boolean {
    return this.history.inputs.some(
      ({ state, mode, text }) =>
        state === "canceled" && mode !== "steer" && text.includes(`- ${job} `),
    );
  }

  hasFailedWake(job: string): boolean {
    return [...this.requests.values()].some(
      ({ texts, outcome }) =>
        outcome?.kind === "failed" && texts.some((text) => text.includes(`- ${job} `)),
    );
  }

  /** The conversation that a message of a user is in. */
  threadOf(name: string): string | undefined {
    return this.history.inputs.find(({ text }) => namesIn(text).includes(name))?.threadId;
  }

  inputOf({ inputId }: Request): StoredInput | undefined {
    return this.history.inputs.find(({ id }) => id === inputId);
  }

  nameOf(request: Request): string {
    return this.inputOf(request)?.text ?? (request.texts.join(" ") || "a message");
  }

  /** The request that a run began with. */
  ownerOf(requestId: string): Request | undefined {
    return [...this.requests.values()].findLast(
      (request) => request.requestId === requestId && request.queue !== "steer",
    );
  }

  /** How a run ended. A steer can begin it, and the message that it was for joins it. */
  outcomeOf(requestId: string): Outcome | undefined {
    const { outcome } = this.ownerOf(requestId) ?? {};
    if (outcome?.code !== JOINED) return outcome;
    const others = [...this.requests.values()].filter((other) => other.requestId === requestId);
    return others.find((other) => other.outcome && !other.outcome.code)?.outcome ?? outcome;
  }

  /** Core gives up on a request after five deliveries, and asks its user to send it again. */
  isGivenUp({ streamId }: Pick<Row, "streamId">): boolean {
    return streamId !== null && this.interrupted.has(streamId);
  }

  /** Whether Core still has to take output into the history. */
  get hasUnreadOutput(): boolean {
    return hasUnreadOutput(this.redis);
  }

  /** Whether the last that a run has told of itself is that it failed. Its request can still be open then. */
  hasToldOfFailure(requestId: string): boolean {
    const last = this.redis.streams
      .get(LIFECYCLE)
      ?.findLast(
        ({ fields }) => fields.type === "evt.request.lifecycle.changed" && fields.key === requestId,
      );
    if (!last) return false;
    const { json } = JSON.parse(last.fields.data!) as { readonly json: { readonly state: string } };
    return json.state === "failed";
  }

  #noteLostOutputs(before: RedisKeyspace): void {
    const { redis } = this;
    const kept = new Set(redis.streams.get(NATIVE_OUTPUT)?.map(({ id }) => id));
    for (const { id, fields } of before.stream(redis.streamKey(NATIVE_OUTPUT))?.entries ?? []) {
      if (kept.has(id)) continue;
      const { json } = JSON.parse(fields.data!) as StoredOutput;
      this.lostOutputs.add(json.requestId);
    }
  }

  /** Reads what Core has stored since the last time. */
  observe(): void {
    const [version] = this.records.read<{ data_version: number }>("PRAGMA data_version");
    if (!version || version.data_version === this.#version) return;
    this.#version = version.data_version;
    const rows = this.records.read<Row>(
      `SELECT request_delivery_id AS id, request_id AS requestId, state,
         terminal_outcome_json AS outcome, publication_stream_id AS streamId
       FROM request_delivery_records ORDER BY created_at, request_delivery_id`,
    );
    const present = new Map(rows.map((row) => [row.id, row]));
    for (const { id, state } of this.requests.values())
      if (!present.has(id) && state !== "terminal")
        this.simulation.violation({
          invariant: "known-request-is-kept",
          operation: state,
          detail: `The record of ${id} is gone before it ended`,
        });
    for (const row of rows) if (this.owns(row.id)) this.#follow(row);
  }

  #follow(row: Row): void {
    const request = this.requests.get(row.id) ?? this.#record(row);
    const { simulation } = this;
    if (request.state === "terminal" && row.state !== "terminal")
      simulation.violation({
        invariant: "request-end-is-final",
        operation: request.queue,
        detail: `${this.nameOf(request)} is ${row.state} again`,
      });
    // The record of a request that has ended no longer has it.
    request.streamId = row.streamId ?? request.streamId;
    if (request.state === row.state) return;
    request.state = row.state;
    if (row.state === "accepted")
      request.accepted = {
        generation: this.core,
        clock: simulation.clockReading("core"),
        on: simulation.wallOf("core"),
      };
    if (row.state !== "terminal") return;
    request.outcome = JSON.parse(row.outcome!) as Outcome;
    request.endedBy = this.core;
    request.endedAt = simulation.now;
    request.endedOn = simulation.wallNow;
    const { kind, code = "" } = request.outcome;
    simulation.note(`${this.nameOf(request)} ended: ${kind} ${code}`);
  }

  /** Reads a new record while it still has the request. */
  #record(row: Row): Request {
    const [stored] = this.records.read<{ envelope: string | null }>(
      "SELECT envelope_json AS envelope FROM request_delivery_records WHERE request_delivery_id = ?",
      row.id,
    );
    if (!stored?.envelope) return this.simulation.defect(`${row.requestId} was accepted unseen`);
    const { data, headers } = (JSON.parse(stored.envelope) as StoredEnvelope).json;
    const raw = data.raw as { readonly native?: { readonly inputId: string } } | undefined;
    const written = data.messages.map(({ role, content }) => {
      if (role !== "user") return [];
      if (typeof content === "string") return [content];
      return content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    });
    const texts = written.at(-1) ?? [];
    const request: Request = {
      id: row.id,
      requestId: row.requestId,
      inputId: raw?.native?.inputId,
      channel: headers.session_id ?? "",
      queue: data.queue,
      texts,
      inputs: texts.flatMap(namesIn),
      recordedAt: this.simulation.now,
      state: "prepared",
      streamId: row.streamId,
      outcome: undefined,
      endedBy: undefined,
      endedAt: undefined,
      endedOn: undefined,
    };
    this.requests.set(row.id, request);
    return request;
  }

  close(): void {
    this.records.close();
    this.#transcripts.close();
  }
}
