import path from "node:path";
import type {
  ScheduledRun,
  ScheduleTiming,
} from "@stanley2058/lilac-workflow/schedules/schedule-domain";
import type { Simulation } from "../engine/simulation";
import { SCHEDULE_DB } from "./core-schedules";
import { StoredRows } from "./sqlite-rows";

/** `HEARTBEAT_DISCOVERY_ID` of schedule-domain.ts. The heartbeat keeps it for itself. */
export const DISCOVERY = "heartbeat-discovery";

/** The first words of `scheduledRunLines` in schedule-prompt.ts. */
export const SCHEDULED_RUN = /^Scheduled run of "/mu;

export type ScheduleRow = {
  readonly id: string;
  readonly name: string;
  readonly platform: string;
  readonly session: string;
  /** Who asked for it, by the ID that the platform knows. */
  readonly user: string | null;
  readonly timing: ScheduleTiming;
  readonly hasCheck: number;
  readonly expiresAt: number | null;
  readonly state: "active" | "paused" | "ended";
  readonly endReason: string | null;
  readonly nextRunAt: number | null;
  readonly runRequestedAt: number | null;
  readonly pending: ScheduledRun | null;
  readonly lastError: string | null;
  readonly lastOutcome: "passed" | "waiting" | "failed" | null;
  readonly updatedAt: number;
  readonly revision: number;
  readonly note: string;
};

type Stored = Omit<ScheduleRow, "timing" | "pending"> & {
  readonly timing: string;
  readonly pending: string | null;
};

/** The schedules that Core has stored, without the one of the heartbeat itself. */
export class ScheduleRows {
  readonly #rows: StoredRows;
  #known: { readonly stored: readonly Stored[]; readonly rows: readonly ScheduleRow[] } | undefined;

  constructor(simulation: Simulation, directory: string) {
    this.#rows = new StoredRows(simulation, path.join(directory, SCHEDULE_DB), "schedule_notes");
  }

  all(): readonly ScheduleRow[] {
    const stored = this.#rows.read<Stored>(
      `SELECT s.schedule_id AS id, s.title AS name, s.platform, s.session_id AS session, s.owner_user_id AS user, s.timing_json AS timing,
         s.check_json IS NOT NULL AS hasCheck, s.expires_at AS expiresAt, s.state, s.end_reason AS endReason,
         s.next_run_at AS nextRunAt, s.run_requested_at AS runRequestedAt, s.pending_run_json AS pending,
         json_extract(s.last_check_json, '$.outcome') AS lastOutcome, s.last_error AS lastError, s.updated_at AS updatedAt,
         s.note_revision AS revision, n.note
       FROM schedules AS s
       JOIN schedule_notes AS n ON n.schedule_id = s.schedule_id AND n.revision = s.note_revision
       WHERE s.schedule_id != ? ORDER BY s.created_at, s.schedule_id`,
      DISCOVERY,
    );
    if (this.#known?.stored !== stored) {
      const rows = stored.map((row) => ({
        ...row,
        timing: JSON.parse(row.timing) as ScheduleTiming,
        pending: row.pending === null ? null : (JSON.parse(row.pending) as ScheduledRun),
      }));
      this.#known = { stored, rows };
    }
    return this.#known.rows;
  }

  find(id: string): ScheduleRow | undefined {
    return this.all().find((row) => row.id === id);
  }

  close(): void {
    this.#rows.close();
  }
}
