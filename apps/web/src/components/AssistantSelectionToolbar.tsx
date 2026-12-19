import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Quote } from "lucide-react";
import { CITATION_TEXT_LIMIT } from "@stanley2058/lilac-client-protocol";
import { captureAssistantSelection, selectionEndRect } from "../assistant-selection";
import { citationStore } from "../citation-store";
import { Button } from "./ui/button";
import { toast } from "./ui/toast";

export function AssistantSelectionToolbar({
  viewport,
  threadId,
}: {
  viewport: HTMLElement | null;
  threadId: string;
}) {
  const [selection, setSelection] = useState<ReturnType<typeof captureAssistantSelection>>();
  const [docked, setDocked] = useState(false);
  const [point, setPoint] = useState<{ x: number; top: number; bottom: number }>();
  const button = useRef<HTMLButtonElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!viewport) return;
    let dragging = false;
    let touchInput = false;
    let pressing = false;
    let pressEnd: ReturnType<typeof setTimeout> | undefined;
    let dismissed = false;
    let frame: number | undefined;
    let multiClick: ReturnType<typeof setTimeout> | undefined;
    const clear = () => setSelection(undefined);
    const dismiss = () => {
      dismissed = true;
      clear();
    };
    const capture = () => {
      const captured = captureAssistantSelection(viewport, document.getSelection());
      if (!captured || captured.anchor.source.dataset.citationThread !== threadId) {
        clear();
        return;
      }
      setDocked(touchInput);
      if (touchInput) {
        setSelection(captured);
        return;
      }
      const rect = selectionEndRect(captured.anchor);
      const bounds = viewport.getBoundingClientRect();
      if (!rect.width || rect.bottom < bounds.top || rect.top > bounds.bottom) {
        clear();
        return;
      }
      setPoint({
        x: captured.anchor.backwards ? rect.left : rect.right,
        top: Math.max(rect.top, bounds.top),
        bottom: Math.min(rect.bottom, bounds.bottom),
      });
      setSelection(captured);
    };
    const down = (event: PointerEvent) => {
      clearTimeout(pressEnd);
      const control = toolbar.current ?? button.current;
      pressing = !!control?.contains(event.target instanceof Node ? event.target : null);
      if (pressing) return;
      touchInput = event.pointerType === "touch";
      const target = event.target instanceof Element ? event.target : undefined;
      dragging =
        event.button === 0 &&
        !!target &&
        viewport.contains(target) &&
        !target.closest("button,[role=button],input,textarea,[contenteditable]");
      dismissed = !dragging;
      if (!touchInput || !dragging) clear();
      clearTimeout(multiClick);
      multiClick = undefined;
    };
    const up = (event: MouseEvent) => {
      if (!dragging) return;
      dragging = false;
      clearTimeout(multiClick);
      multiClick = setTimeout(
        () => {
          multiClick = undefined;
          capture();
        },
        event.detail > 1 ? 500 : 0,
      );
    };
    const changed = () => {
      if (pressing || dismissed || dragging || multiClick !== undefined) return;
      if (button.current === document.activeElement) return;
      cancelAnimationFrame(frame ?? 0);
      frame = requestAnimationFrame(() => capture());
    };
    const selectionChanged = () => {
      // Native selection handles can take over touch input without delivering pointerup.
      if (touchInput) {
        dragging = false;
        dismissed = false;
      }
      changed();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        dismiss();
        return;
      }
      if (!dragging) dismissed = false;
      if (event.key === "Tab" && !event.shiftKey && button.current && !button.current.disabled) {
        event.preventDefault();
        button.current.focus({ preventScroll: true });
      }
    };
    const released = (event: PointerEvent) => {
      if (pressing) {
        // iOS can clear the selection before it delivers the tap's click.
        pressEnd = setTimeout(() => {
          pressing = false;
          changed();
        }, 400);
        return;
      }
      if (event.pointerType === "mouse" || !dragging) return;
      dragging = false;
      changed();
    };
    const moved = () => {
      if (!touchInput) dismiss();
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("mouseup", up);
    document.addEventListener("pointerup", released);
    document.addEventListener("pointercancel", released);
    document.addEventListener("selectionchange", selectionChanged);
    document.addEventListener("keydown", key);
    viewport.addEventListener("scroll", moved, { passive: true });
    window.addEventListener("resize", moved);
    window.addEventListener("blur", dismiss);
    return () => {
      clearTimeout(multiClick);
      clearTimeout(pressEnd);
      cancelAnimationFrame(frame ?? 0);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("mouseup", up);
      document.removeEventListener("pointerup", released);
      document.removeEventListener("pointercancel", released);
      document.removeEventListener("selectionchange", selectionChanged);
      document.removeEventListener("keydown", key);
      viewport.removeEventListener("scroll", moved);
      window.removeEventListener("resize", moved);
      window.removeEventListener("blur", dismiss);
    };
  }, [viewport, threadId]);
  useLayoutEffect(() => {
    const element = toolbar.current;
    if (!element || !point) return;
    const rect = element.getBoundingClientRect();
    const above = point.top - rect.height - 6;
    const fitsAbove = above >= 8;
    const top = fitsAbove ? above : point.bottom + 6;
    const left = point.x - rect.width / 2;
    element.style.left = `${Math.max(8, Math.min(left, innerWidth - rect.width - 8))}px`;
    element.style.top = `${Math.max(8, Math.min(top, innerHeight - rect.height - 8))}px`;
    element.dataset.side = fitsAbove ? "top" : "bottom";
  }, [point, selection]);
  if (!selection) return null;
  const tooLong = selection.selector.text.length > CITATION_TEXT_LIMIT;
  const cite = () => {
    const insert = citationStore.getState().composers.get(threadId);
    const messageId = selection.anchor.source.dataset.citationSource;
    if (
      !messageId ||
      !insert?.({ version: 1, threadId, messageId, ...selection.selector }, selection.anchor)
    ) {
      toast.add({
        title: "The composer is unavailable or the quote is too long.",
        type: "error",
      });
      return;
    }
    document.getSelection()?.removeAllRanges();
    setSelection(undefined);
  };
  // Native handles and the system edit menu cover controls placed beside a touch selection.
  if (docked)
    return (
      <Button
        ref={button}
        variant="secondary"
        className="motion-safe:animate-in motion-safe:fade-in-0"
        data-ui="cite-selection"
        disabled={tooLong}
        onClick={cite}
      >
        <Quote />
        {tooLong ? "Selection too long to cite" : "Cite selection"}
      </Button>
    );
  if (!point) return null;
  return createPortal(
    <div
      ref={toolbar}
      className="fixed z-50 flex rounded-lg bg-popover p-0.5 text-popover-foreground shadow-md ring-1 ring-border motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 data-[side=bottom]:motion-safe:slide-in-from-top-1 data-[side=top]:motion-safe:slide-in-from-bottom-1"
      style={{ left: point.x, top: point.top }}
      onPointerDown={(event) => event.preventDefault()}
    >
      <Button
        ref={button}
        size="sm"
        variant="ghost"
        data-ui="cite-selection"
        disabled={tooLong}
        onClick={cite}
      >
        <Quote />
        {tooLong ? "Selection too long to cite" : "Cite"}
      </Button>
    </div>,
    document.body,
  );
}
