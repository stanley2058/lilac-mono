import { useState } from "react";
import { CalendarClock, ChevronDown } from "lucide-react";
import type { ScheduledRunCard as ScheduledRun } from "@stanley2058/lilac-client-protocol";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/collapsible";
import { Markdown } from "./Markdown";
import { settledStyles } from "./QuestionCard";

export function ScheduledRunCard({ run }: { run: ScheduledRun }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      render={<section data-ui="scheduled-run-card" className={`${settledStyles} text-sm`} />}
    >
      <CollapsibleTrigger
        render={
          <button
            type="button"
            className="-mx-1 flex min-h-7 min-w-0 cursor-pointer items-center gap-2 rounded-md px-1 text-left focus-visible:outline-2 focus-visible:outline-focus"
          />
        }
      >
        <CalendarClock aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">
          <span className="text-muted-foreground">Scheduled</span>
          <span className="font-medium text-foreground"> · {run.title}</span>
        </span>
        <ChevronDown
          aria-hidden="true"
          className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="max-h-96 overflow-y-auto pt-2 pb-1">
        <Markdown text={run.note} preserveLineBreaks />
      </CollapsibleContent>
    </Collapsible>
  );
}
