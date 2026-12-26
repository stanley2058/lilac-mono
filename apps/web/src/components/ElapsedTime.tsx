import { useEffect, useState } from "react";
import { formatDuration } from "../activity-presentation";

export function ElapsedTime({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  const elapsed = now - since;
  useEffect(() => {
    // After an hour the label stops showing seconds.
    const step = elapsed < 3_600_000 ? 1000 : 60_000;
    const timer = setTimeout(() => setNow(Date.now()), step - (Math.max(0, elapsed) % step));
    return () => clearTimeout(timer);
  }, [elapsed]);
  return <>{formatDuration(Math.max(0, elapsed))}</>;
}
