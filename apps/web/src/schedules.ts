import { useMemo } from "react";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import type { NativeClient } from "@stanley2058/lilac-client";
import { useNavigate } from "@tanstack/react-router";
import { createStore } from "zustand/vanilla";
import type { ScheduleSummary } from "@stanley2058/lilac-client-protocol";
import { schedulesOptions, useNativeOnline } from "./queries";
import { useWorkspace } from "./workspace-context";

export type ScheduleSection = { id: string; label: string; schedules: ScheduleSummary[] };

const sections = [
  { id: "attention", label: "Needs attention" },
  { id: "active", label: "Active" },
  { id: "paused", label: "Paused" },
  { id: "ended", label: "Ended" },
] as const;

/** Where a run happens. */
export function schedulePlace({ thread }: ScheduleSummary): string {
  if (!thread) return "Heartbeat";
  return thread.title || "Untitled";
}

/** A pause already answers a failure. */
export function needsAttention({ state, problem }: ScheduleSummary): boolean {
  return problem !== undefined && state !== "paused";
}

function sectionId(schedule: ScheduleSummary): (typeof sections)[number]["id"] {
  return needsAttention(schedule) ? "attention" : schedule.state;
}

function bySoonest(first: ScheduleSummary, second: ScheduleSummary): number {
  return (first.nextRunAt ?? Infinity) - (second.nextRunAt ?? Infinity) || 0;
}

export function scheduleSections(
  schedules: readonly ScheduleSummary[],
  filter: { query?: string; threadId?: string } = {},
): ScheduleSection[] {
  const query = filter.query?.trim().toLowerCase() ?? "";
  const matching = schedules
    .filter((schedule) => {
      if (filter.threadId && schedule.thread?.id !== filter.threadId) return false;
      return `${schedule.title}\n${schedulePlace(schedule)}`.toLowerCase().includes(query);
    })
    .sort(bySoonest);
  return sections
    .map(({ id, label }) => ({
      id,
      label,
      schedules: matching.filter((schedule) => sectionId(schedule) === id),
    }))
    .filter((section) => section.schedules.length > 0);
}

/** The sidebar and the main list share one open row. */
export const scheduleViewStore = createStore<{ openId?: string }>(() => ({}));

export function showSchedule(openId: string | undefined) {
  scheduleViewStore.setState({ openId });
}

export function useSchedules(query: string, threadId: string | undefined) {
  const { client } = useWorkspace();
  const online = useNativeOnline(client);
  const { data, error } = useQuery({ ...schedulesOptions(client), enabled: online });
  const items = data?.items;
  return {
    sections: useMemo(
      () => scheduleSections(items ?? [], { query, threadId }),
      [items, query, threadId],
    ),
    /** Undefined while the thread has no schedule left to name it. */
    threadTitle: threadId
      ? items?.find((schedule) => schedule.thread?.id === threadId)?.thread?.title
      : undefined,
    loaded: items !== undefined,
    error: error?.message,
  };
}

export function useOpenThreadSchedules() {
  const navigate = useNavigate();
  return (threadId: string) =>
    void navigate({
      to: ".",
      search: ({ settings }) => ({ settings, view: "scheduled", otherThread: threadId }),
      state: true,
      hash: true,
    });
}

/** The thread's own flag covers only active schedules, and archiving also ends paused ones. */
export async function archivingEndsSchedules(
  queries: QueryClient,
  client: NativeClient,
  threadId: string,
): Promise<boolean> {
  const { items } = await queries.query(schedulesOptions(client));
  return items.some(
    ({ thread, state, starting }) => thread?.id === threadId && (state !== "ended" || starting),
  );
}
