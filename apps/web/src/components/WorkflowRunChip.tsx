import { lazy, Suspense, useState, type Ref } from "react";
import { useQuery } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import type { WorkflowRunSummary } from "@stanley2058/lilac-client-protocol";
import { workflowRunOptions } from "../queries";
import { useOptionalWorkspace } from "../workspace-context";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { useVisibleOnline } from "./use-visible-online";
import { workflowStatuses } from "./WorkflowStatusIcon";

const WorkflowRunDialog = lazy(() => import("./WorkflowRunDialog"));

/** The shared spinner renders a div, which is invalid in the paragraph that holds this chip. */
function ChipStatusIcon({ status }: { status: WorkflowRunSummary["card"]["status"] }) {
  const { icon, tone } = workflowStatuses[status];
  const Icon = icon === "spinner" ? LoaderCircle : icon;
  return <Icon aria-hidden="true" className={`size-3.5 shrink-0 ${tone}`} />;
}

export function WorkflowRunBadge({
  run,
  onClick,
  ref,
}: {
  run: WorkflowRunSummary;
  onClick: () => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  const { name, status, progress } = run.card;
  const label = workflowStatuses[status].label;
  return (
    <Tooltip>
      <TooltipTrigger
        ref={ref}
        render={
          <Button
            type="button"
            variant="reference"
            data-ui="workflow-run-chip"
            data-status={status}
            aria-label={`Workflow ${name}, ${label}`}
            className="inline-flex h-auto max-w-full gap-1 rounded-sm px-2 no-underline [font-weight:inherit] hover:no-underline"
            onClick={onClick}
          >
            <ChipStatusIcon status={status} />
            <span className="truncate">{name}</span>
          </Button>
        }
      />
      <TooltipContent className="max-w-sm">
        <div className="min-w-0 space-y-1 break-words">
          <div className="font-medium">{name}</div>
          <div>
            {label}
            {progress.total > 0 ? ` · ${progress.completed} of ${progress.total} steps` : ""}
          </div>
          <div className="break-all">{run.id}</div>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

export function WorkflowRunChip({ runId }: { runId: string }) {
  const workspace = useOptionalWorkspace();
  const [open, setOpen] = useState(false);
  const { ref, enabled } = useVisibleOnline(workspace?.client);
  const query = useQuery({
    ...workflowRunOptions(workspace?.client, runId, true),
    enabled,
    retry: false,
  });
  if (!query.data)
    return (
      <code ref={ref} data-ui="workflow-run-id">
        {runId}
      </code>
    );
  return (
    <>
      <WorkflowRunBadge ref={ref} run={query.data} onClick={() => setOpen(true)} />
      {open ? (
        <Suspense fallback={null}>
          <WorkflowRunDialog runId={runId} onClose={() => setOpen(false)} />
        </Suspense>
      ) : null}
    </>
  );
}
