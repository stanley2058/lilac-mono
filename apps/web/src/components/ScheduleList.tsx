import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "zustand";
import { ArrowUpRight, ChevronRight, MoreHorizontal, Play, Trash2, X } from "lucide-react";
import type { ScheduleDetail, ScheduleSummary } from "@stanley2058/lilac-client-protocol";
import { queryNativeRPC, scheduleOptions, useNativeOnline } from "../queries";
import { momentLabel, timingLabel } from "../schedule-time";
import {
  needsAttention,
  schedulePlace,
  scheduleViewStore,
  showSchedule,
  useSchedules,
} from "../schedules";
import { useWorkspace } from "../workspace-context";
import { Markdown } from "./Markdown";
import { scheduleProblems } from "./ScheduleSidebar";
import { ErrorNotice, IconButton, Modal, uiError } from "./ui";
import { Button } from "./ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Skeleton } from "./ui/skeleton";
import { Switch } from "./ui/switch";
import { toast } from "./ui/toast";

type ScheduleAction = "enable" | "pause" | "run" | "delete";

function useScheduleAction(scheduleId: string) {
  const { client } = useWorkspace();
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (action: ScheduleAction) =>
      queryNativeRPC(client, (rpc) => {
        switch (action) {
          case "enable":
          case "pause":
            return rpc.schedules.update({ scheduleId, enabled: action === "enable" });
          case "run":
            return rpc.schedules.run({ scheduleId });
          case "delete":
            return rpc.schedules.delete({ scheduleId });
        }
      }),
    // Waiting for the list keeps the switch where it was set instead of flashing back.
    onSettled: () => queries.invalidateQueries({ queryKey: ["schedules"] }),
    onError: (error) => toast.add({ title: uiError(error), type: "error" }),
  });
}

function ScheduleMeta({ schedule }: { schedule: ScheduleSummary }) {
  const problem = needsAttention(schedule) ? schedule.problem : undefined;
  const parts = [
    timingLabel(schedule),
    schedule.starting ? "Starting" : undefined,
    !schedule.starting && schedule.nextRunAt !== undefined
      ? `Next ${momentLabel(schedule.nextRunAt)}`
      : undefined,
    schedule.lastRunAt === undefined ? undefined : `Last ${momentLabel(schedule.lastRunAt)}`,
  ].filter(Boolean);
  return (
    <span className="block truncate text-xs text-muted-foreground">
      {problem ? <span className="text-danger">{scheduleProblems[problem]} · </span> : null}
      {parts.join(" · ")}
    </span>
  );
}

function SchedulePlace({
  schedule,
  className,
  onOpen,
}: {
  schedule: ScheduleSummary;
  className: string;
  onOpen: () => void;
}) {
  const title = schedulePlace(schedule);
  if (!schedule.thread)
    return <span className={`px-2 text-sm text-muted-foreground ${className}`}>{title}</span>;
  return (
    <Button
      variant="ghost"
      size="sm"
      data-ui="schedule-open-thread"
      aria-label={`Open ${title}`}
      className={`gap-1 px-2 text-muted-foreground ${className}`}
      onClick={onOpen}
    >
      <span className="min-w-0 truncate">{title}</span>
      <ArrowUpRight className="flex-none" aria-hidden="true" />
    </Button>
  );
}

/** `detail` is undefined while it loads. */
export function ScheduleRow({
  schedule,
  detail,
  detailError,
  open,
  enabled,
  disabled,
  onOpenChange,
  onOpenThread,
  onAction,
}: {
  schedule: ScheduleSummary;
  detail?: ScheduleDetail;
  detailError?: string;
  open: boolean;
  /** The state that a pending change will set. */
  enabled?: boolean;
  disabled?: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenThread: () => void;
  onAction: (action: ScheduleAction) => void;
}) {
  const ended = schedule.state === "ended";
  const locked = disabled || !schedule.canEdit;
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      data-ui="schedule-row"
      className="rounded-lg hover:bg-surface-hover data-[open]:bg-surface-hover"
    >
      <div className="flex items-center gap-2 pr-2">
        <CollapsibleTrigger
          render={
            <button
              type="button"
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg py-2 pl-2 text-left focus-visible:outline-2 focus-visible:outline-focus"
            />
          }
        >
          <ChevronRight
            aria-hidden="true"
            className={`size-4 flex-none text-muted-foreground transition-transform ${open ? "rotate-90" : ""}`}
          />
          <span className="min-w-0 flex-1">
            <span
              className={`block truncate text-sm font-medium ${ended ? "text-muted-foreground" : ""}`}
            >
              {schedule.title}
            </span>
            <ScheduleMeta schedule={schedule} />
          </span>
        </CollapsibleTrigger>
        <SchedulePlace
          schedule={schedule}
          className="max-w-48 max-workspace:hidden"
          onOpen={onOpenThread}
        />
        {ended ? null : (
          <Switch
            size="sm"
            aria-label={`${schedule.title} on`}
            checked={enabled ?? schedule.state === "active"}
            disabled={locked}
            onCheckedChange={(checked) => onAction(checked ? "enable" : "pause")}
          />
        )}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <IconButton
                label={`Actions for ${schedule.title}`}
                tooltip="Options"
                disabled={locked}
              >
                <MoreHorizontal />
              </IconButton>
            }
          />
          <DropdownMenuContent align="end" className="min-w-36">
            {ended ? null : (
              <DropdownMenuItem disabled={schedule.starting} onClick={() => onAction("run")}>
                <Play />
                Run now
              </DropdownMenuItem>
            )}
            <DropdownMenuItem variant="destructive" onClick={() => onAction("delete")}>
              <Trash2 />
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <CollapsibleContent className="flex flex-col gap-3 px-8 pt-1 pb-4">
        <ErrorNotice message={detailError} />
        {detail ? <ScheduleDetails detail={detail} ended={ended} /> : null}
        {!detail && !detailError ? <Skeleton className="h-16 w-full" /> : null}
        <SchedulePlace
          schedule={schedule}
          className="-ml-2 max-w-full self-start workspace:hidden"
          onOpen={onOpenThread}
        />
      </CollapsibleContent>
    </Collapsible>
  );
}

function ScheduleDetails({ detail, ended }: { detail: ScheduleDetail; ended: boolean }) {
  const { check } = detail;
  return (
    <>
      {detail.runError ? (
        <p className="m-0 text-sm text-danger wrap-anywhere">{detail.runError}</p>
      ) : null}
      <div className="max-h-96 overflow-y-auto text-sm">
        <Markdown text={detail.note} preserveLineBreaks />
      </div>
      {check ? (
        <DetailBlock
          label="Check"
          aside={check.lastAt === undefined ? undefined : momentLabel(check.lastAt)}
        >
          <pre className="m-0 max-h-48 overflow-auto rounded-md bg-background px-3 py-2 text-xs whitespace-pre-wrap wrap-anywhere">
            {check.command}
          </pre>
          {check.failure ? (
            <pre className="m-0 max-h-48 overflow-auto text-xs whitespace-pre-wrap text-danger wrap-anywhere">
              {check.failure}
            </pre>
          ) : null}
        </DetailBlock>
      ) : null}
      {detail.expiresAt === undefined || ended ? null : (
        <p className="m-0 text-xs text-muted-foreground">Ends {momentLabel(detail.expiresAt)}</p>
      )}
    </>
  );
}

function DetailBlock({
  label,
  aside,
  children,
}: {
  label: string;
  aside?: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="m-0 flex gap-2 text-xs font-medium">
        {label}
        {aside ? <span className="font-normal text-muted-foreground">{aside}</span> : null}
      </h3>
      {children}
    </section>
  );
}

function LiveScheduleRow({
  schedule,
  onOpenThread,
  onDelete,
}: {
  schedule: ScheduleSummary;
  onOpenThread: (schedule: ScheduleSummary) => void;
  onDelete: (schedule: ScheduleSummary) => void;
}) {
  const { client } = useWorkspace();
  const online = useNativeOnline(client);
  const open = useStore(scheduleViewStore, (state) => state.openId === schedule.id);
  const { data: detail, error } = useQuery({
    ...scheduleOptions(client, schedule.id),
    enabled: online && open,
  });
  const action = useScheduleAction(schedule.id);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) root.current?.scrollIntoView({ block: "nearest" });
  }, [open]);
  const pending = action.isPending ? action.variables : undefined;
  return (
    <div ref={root}>
      <ScheduleRow
        schedule={pending === "run" ? { ...schedule, starting: true } : schedule}
        detail={detail}
        detailError={detail ? undefined : error?.message}
        open={open}
        enabled={pending === "enable" || pending === "pause" ? pending === "enable" : undefined}
        disabled={!online || action.isPending}
        onOpenChange={(next) => showSchedule(next ? schedule.id : undefined)}
        onOpenThread={() => onOpenThread(schedule)}
        onAction={(next) => (next === "delete" ? onDelete(schedule) : action.mutate(next))}
      />
    </div>
  );
}

function DeleteDialog({
  schedule,
  onClose,
}: {
  schedule: ScheduleSummary | undefined;
  onClose: () => void;
}) {
  const [held, setHeld] = useState(schedule);
  if (schedule && schedule !== held) setHeld(schedule);
  const remove = useScheduleAction(held?.id ?? "");
  return (
    <Modal open={!!schedule} title="Delete schedule?" onClose={onClose}>
      <p className="m-0 wrap-anywhere">{held?.title}</p>
      <div className="dialog-actions mt-6 flex justify-end gap-2">
        <Button variant="secondary" className="rounded-sm px-4" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          className="rounded-sm px-4"
          disabled={remove.isPending}
          onClick={() => remove.mutate("delete", { onSuccess: onClose })}
        >
          Delete
        </Button>
      </div>
    </Modal>
  );
}

export function ScheduleList({
  query,
  threadId,
  onOpenThread,
  onShowAll,
}: {
  query: string;
  threadId?: string;
  onOpenThread: (schedule: ScheduleSummary) => void;
  onShowAll: () => void;
}) {
  const { sections, threadTitle, loaded, error } = useSchedules(query, threadId);
  const [deleting, setDeleting] = useState<ScheduleSummary>();
  useEffect(() => () => showSchedule(undefined), []);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="thread-header flex h-[var(--ui-header-height)] min-h-0 items-center gap-2 px-6 py-0.5 max-workspace:pl-15 group-[.sidebar-hidden]/workspace:pl-15">
        <h1 className="m-0 truncate text-base font-medium">Scheduled</h1>
        {threadId ? (
          <Button
            variant="secondary"
            size="sm"
            aria-label="Show all schedules"
            className="min-w-0 max-w-64 gap-1"
            onClick={onShowAll}
          >
            <span className="min-w-0 truncate">{threadTitle || "Conversation"}</span>
            <X aria-hidden="true" className="flex-none" />
          </Button>
        ) : null}
      </header>
      <ErrorNotice message={error} />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-2 pb-8 max-workspace:px-2">
        <div className="mx-auto flex max-w-3xl flex-col gap-0.5">
          {/* One parent for all sections, so a row keeps its focus when it changes section. */}
          {sections.flatMap((section) => [
            <h2
              key={section.id}
              className="m-0 px-2 pb-0.5 text-xs font-medium text-muted-foreground not-first:mt-6"
            >
              {section.label}
            </h2>,
            ...section.schedules.map((schedule) => (
              <LiveScheduleRow
                key={schedule.id}
                schedule={schedule}
                onOpenThread={onOpenThread}
                onDelete={setDeleting}
              />
            )),
          ])}
          {!loaded && !error ? <Skeleton className="h-12 w-full rounded-lg" /> : null}
          {loaded && !sections.length ? (
            <p className="m-0 py-16 text-center text-sm text-muted-foreground">
              {query
                ? "No matching schedules"
                : "Nothing scheduled. Ask for one in a conversation."}
            </p>
          ) : null}
        </div>
      </div>
      <DeleteDialog schedule={deleting} onClose={() => setDeleting(undefined)} />
    </div>
  );
}
