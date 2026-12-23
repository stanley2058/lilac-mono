import { useCallback, useState } from "react";
import type { NativeClient } from "@stanley2058/lilac-client";
import { useNativeOnline } from "../queries";

/**
 * For data that one element shows. `enabled` is true while the element with `ref` is near the screen
 * and the client is online, so the size of an answer does not decide how many calls Core gets.
 */
export function useVisibleOnline(client: NativeClient | undefined) {
  const online = useNativeOnline(client);
  const [visible, setVisible] = useState(false);
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element) return;
    const observer = new IntersectionObserver(
      (entries) => setVisible(entries.at(-1)!.isIntersecting),
      { scrollMargin: "25%" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, enabled: visible && online };
}
