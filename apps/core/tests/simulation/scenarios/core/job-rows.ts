import path from "node:path";
import { JOB_DB } from "../../models/jobs";
import { StoredRows } from "../../models/sqlite-rows";
import { WORK_IS_KEPT_MS } from "./context-checks";
import { hasNoHistory, KNOWN_FAULTS } from "./known-faults";
import type { JobState } from "./state";

/** `maxConsecutiveWakes` in job-domain.ts */
const MOST_WAKES = 10;

export type JobRow = {
  readonly id: string;
  readonly label: string;
  readonly mode: string;
  readonly status: string;
  readonly delivery: string;
  readonly exitCode: number | null;
  readonly stopReason: string | null;
  readonly deliveryId: string | null;
  readonly requestId: string;
  readonly pid: number | null;
  /** The message that a wake answers. */
  readonly origin: string | null;
  readonly session: string;
  /** The wake that Core has last sent for it. */
  readonly wakeId: string | null;
};

/** The background jobs that Core has stored. */
export class JobRows {
  readonly #rows: StoredRows;

  constructor(private readonly state: JobState) {
    const file = path.join(state.directory, JOB_DB);
    this.#rows = new StoredRows(state.simulation, file, "background_job_wake_budgets");
  }

  all(): readonly JobRow[] {
    return this.#rows.read<JobRow>(
      `SELECT job_id AS id, label, mode, status, delivery, exit_code AS exitCode, stop_reason AS stopReason,
           request_delivery_id AS deliveryId, request_id AS requestId, pid, origin_message_id AS origin,
           session_id AS session, wake_id AS wakeId
         FROM background_jobs ORDER BY created_at, job_id`,
    );
  }

  /** The event of an await job waits for the next run of its session when its request is gone. */
  waitsForWake(row: JobRow): boolean {
    return (
      row.mode === "service" &&
      row.delivery === "pending" &&
      !this.state.isWakeStopped?.(row.label) &&
      !this.#sharesWakeWithoutMessage(row) &&
      !this.#isWakeOver(row) &&
      !this.#isWakeHeldBack(row) &&
      !this.#outlivesItsSession(row) &&
      !hasNoHistory(this.state, row.deliveryId)
    );
  }

  /** Core wakes a session with what it has stored of it, and that is gone after a month. */
  #outlivesItsSession({ deliveryId }: JobRow): boolean {
    const request = this.state.requests.get(deliveryId ?? "");
    if (request?.endedOn === undefined || this.state.hasTranscript(request.channel)) return false;
    return this.state.simulation.wallNow - request.endedOn > WORK_IS_KEPT_MS;
  }

  /** Core tells a session of all its jobs with one wake, which answers the message of the first one. */
  #sharesWakeWithoutMessage({ session }: JobRow): boolean {
    const first = this.all().find(
      (row) => row.session === session && row.mode === "service" && row.delivery === "pending",
    );
    if (!first) return false;
    if (first.origin === null) return KNOWN_FAULTS.has("job-of-resumed-run-wakes-nobody");
    if (!this.state.isDeleted?.(first.origin)) return false;
    return KNOWN_FAULTS.has("job-of-deleted-message-wakes-nobody");
  }

  /** Whether its user has cancelled the wake, or its run has failed. */
  #isWakeOver({ wakeId, label }: JobRow): boolean {
    const outcome = this.state.requests.get(wakeId ?? "")?.outcome?.kind;
    if (outcome === "cancelled") return true;
    const hasFailed = outcome === "failed" || this.state.hasFailedWake?.(label);
    return hasFailed === true && KNOWN_FAULTS.has("failed-wake-is-not-repeated");
  }

  /** Core lets jobs wake a session only so often until a user writes there again. */
  #isWakeHeldBack({ session }: JobRow): boolean {
    return this.#rows
      .read<{ session: string; wakes: number }>(
        "SELECT session_id AS session, consecutive_wakes AS wakes FROM background_job_wake_budgets",
      )
      .some((budget) => budget.session === session && budget.wakes >= MOST_WAKES);
  }

  close(): void {
    this.#rows.close();
  }
}
