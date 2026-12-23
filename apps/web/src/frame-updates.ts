/** A hidden tab gets no animation frames, so its updates wait for this instead. */
const HIDDEN_TAB_MS = 1_000;

const waiting = new Set<() => void>();
let stopWaiting: (() => void) | undefined;

function deliver(): void {
  stopWaiting?.();
  stopWaiting = undefined;
  const listeners = [...waiting];
  waiting.clear();
  for (const listener of listeners) listener();
}

/** Calls `listener` once before the next paint, together with all others that wait for it. */
export function notifyBeforePaint(listener: () => void): void {
  waiting.add(listener);
  if (stopWaiting) return;
  const frame = requestAnimationFrame(deliver);
  const timer = setTimeout(deliver, HIDDEN_TAB_MS);
  stopWaiting = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
  };
}

export function cancelNotification(listener: () => void): void {
  waiting.delete(listener);
}
