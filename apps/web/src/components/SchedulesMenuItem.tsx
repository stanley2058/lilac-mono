import { CalendarClock } from "lucide-react";
import { useOpenThreadSchedules } from "../schedules";
import { ContextMenuItem } from "./ui/context-menu";

export function SchedulesContextMenuItem({ threadId }: { threadId: string }) {
  const openSchedules = useOpenThreadSchedules();
  return (
    <ContextMenuItem onClick={() => openSchedules(threadId)}>
      <CalendarClock />
      Schedules
    </ContextMenuItem>
  );
}
