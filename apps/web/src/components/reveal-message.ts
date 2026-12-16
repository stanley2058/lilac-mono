const MAX_FRAMES = 180;
const STABLE_FRAMES = 5;
const GAP_PX = 8;

export function workflowCardSelector(messageId: string) {
  return `[data-workflow-card="${CSS.escape(messageId)}"]`;
}

/** A workflow post renders as a bare card with no message element. */
export function messageSelector(messageId: string) {
  return `[data-message-id="${CSS.escape(messageId)}"], ${workflowCardSelector(messageId)}`;
}

/**
 * Keeps a message or workflow card at the top of the viewport while the rows above it measure and
 * hydrate. Stops once the position holds, or at the viewer's first input.
 */
export function revealMessage({
  viewport,
  selector,
  topInset,
  seek,
  onStop,
}: {
  viewport: HTMLElement;
  selector: string;
  topInset: number;
  /** Brings the target's row into range while the target is not mounted yet. */
  seek: () => void;
  onStop?: () => void;
}) {
  let frame = 0;
  let frames = 0;
  let stable = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    viewport.removeEventListener("wheel", stop);
    viewport.removeEventListener("pointerdown", stop);
    viewport.ownerDocument.removeEventListener("keydown", stop);
    onStop?.();
  };
  const step = () => {
    frames += 1;
    if (frames > MAX_FRAMES) return stop();
    const target = viewport.querySelector(selector);
    if (!target) {
      seek();
      frame = requestAnimationFrame(step);
      return;
    }
    const before = viewport.scrollTop;
    const offset =
      target.getBoundingClientRect().top - viewport.getBoundingClientRect().top - topInset - GAP_PX;
    if (Math.abs(offset) > 1) viewport.scrollTop = before + offset;
    // A target near the end of the thread cannot reach the top, which also counts as settled.
    stable = viewport.scrollTop === before ? stable + 1 : 0;
    if (stable >= STABLE_FRAMES) return stop();
    frame = requestAnimationFrame(step);
  };
  viewport.addEventListener("wheel", stop, { passive: true });
  // Pointer input covers touch and the scrollbar. Keys scroll without an event on the viewport.
  viewport.addEventListener("pointerdown", stop, { passive: true });
  viewport.ownerDocument.addEventListener("keydown", stop);
  frame = requestAnimationFrame(step);
  return stop;
}
