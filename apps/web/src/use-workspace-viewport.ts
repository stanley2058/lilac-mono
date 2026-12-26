import { useLayoutEffect, useRef } from "react";

export function useWorkspaceViewport() {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    // A root :has(.app-shell) selector makes typing in the editor restyle the entire workspace.
    const root = element.ownerDocument.documentElement;
    root.dataset.chatWorkspace = "";
    const viewport = window.visualViewport;
    function syncViewport() {
      if (!element || !viewport) return;
      // Safari does not resize viewport units for the keyboard. Preserve normal pinch zoom.
      if (viewport.scale !== 1) {
        element.style.removeProperty("max-height");
        element.style.removeProperty("transform");
        return;
      }
      element.style.maxHeight = `${viewport.height}px`;
      // iOS can pan the layout viewport to reveal the editor even with root overflow hidden.
      // A transform keeps the fixed panel toggles in the same coordinate system as the workspace.
      element.style.transform = `translateY(${viewport.offsetTop}px)`;
    }
    syncViewport();
    viewport?.addEventListener("resize", syncViewport);
    viewport?.addEventListener("scroll", syncViewport);
    return () => {
      delete root.dataset.chatWorkspace;
      viewport?.removeEventListener("resize", syncViewport);
      viewport?.removeEventListener("scroll", syncViewport);
      element.style.removeProperty("max-height");
      element.style.removeProperty("transform");
    };
  }, []);
  return ref;
}
