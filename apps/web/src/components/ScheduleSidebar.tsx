import { memo } from "react";
import { useStore } from "zustand";
import { CalendarCheck, CalendarClock, CircleAlert, CirclePause } from "lucide-react";
import type { ScheduleSummary } from "@stanley2058/lilac-client-protocol";
import { momentLabel, timingLabel } from "../schedule-time";
import { needsAttention, scheduleViewStore, useSchedules } from "../schedules";
import { Button } from "./ui/button";
import { ErrorNotice, VirtualList } from "./ui";

export const scheduleProblems = { check: "Check failed", run: "Could not start" } as const;

const stateIcons = { active: CalendarClock, paused: CirclePause, ended: CalendarCheck } as const;

function statusLabel(schedule: ScheduleSummary): string {
  if (schedule.problem && needsAttention(schedule)) return scheduleProblems[schedule.problem];
  if (schedule.state === "paused") return "Paused";
  if (schedule.state === "ended") return "Ended";
  if (schedule.starting) return "Starting";
  return schedule.nextRunAt === undefined
    ? timingLabel(schedule)
    : `Next ${momentLabel(schedule.nextRunAt)}`;
}

export const ScheduleSidebarRow = memo(function ScheduleSidebarRow({
  schedule,
  onSelect,
}: {
  schedule: ScheduleSummary;
  onSelect: (scheduleId: string) => void;
}) {
  const selected = useStore(scheduleViewStore, (state) => state.openId === schedule.id);
  const failing = needsAttention(schedule);
  const Icon = failing ? CircleAlert : stateIcons[schedule.state];
  return (
    <div className="py-0.5">
      <Button
        variant="ghost"
        aria-current={selected || undefined}
        data-ui="schedule-sidebar-row"
        data-selected={selected || undefined}
        className="flex h-auto w-full min-w-0 items-center justify-start gap-2 px-2 py-1 text-left font-normal data-[selected]:bg-selection data-[selected]:text-selection-foreground"
        onClick={() => onSelect(schedule.id)}
      >
        <Icon
          aria-hidden="true"
          className={`size-4 flex-none ${failing ? "text-danger" : "text-muted-foreground"}`}
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm">{schedule.title}</span>
          <span className="truncate text-xs text-muted-foreground">{statusLabel(schedule)}</span>
        </span>
      </Button>
    </div>
  );
});

export function ScheduleSidebar({
  query,
  threadId,
  onSelect,
}: {
  query: string;
  threadId?: string;
  onSelect: (scheduleId: string) => void;
}) {
  const { sections, loaded, error } = useSchedules(query, threadId);
  const rows = sections.flatMap((section) => section.schedules);
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <ErrorNotice message={error} />
      <VirtualList
        items={rows}
        itemKey={(schedule) => schedule.id}
        label="Schedules"
        className="thread-list flex-1"
        roving={{ selected: "[aria-current]" }}
        estimate={48}
        scrollFade
        render={(schedule) => <ScheduleSidebarRow schedule={schedule} onSelect={onSelect} />}
      />
      {query && loaded && !rows.length ? (
        <p className="empty-list p-4 text-sm text-muted-foreground">No results</p>
      ) : null}
    </div>
  );
}
