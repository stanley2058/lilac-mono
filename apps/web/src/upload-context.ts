import { createContext, useContext, useSyncExternalStore } from "react";
import type { UploadPool } from "./uploads";

export const UploadProgressContext = createContext<
  { pool: UploadPool; threadId: string } | undefined
>(undefined);

/** Whether the message ended, so that a late file no longer reaches it. */
export const UploadsEndedContext = createContext(false);

export function useUploadProgress(resourceId: string) {
  const context = useContext(UploadProgressContext);
  const subscribe = (listener: () => void) =>
    context?.pool.subscribe(context.threadId, listener) ?? (() => {});
  const snapshot = () =>
    context?.pool
      .get(context.threadId)
      .find((item) => (item.resourceId ?? item.key) === resourceId);
  const attachment = useSyncExternalStore(subscribe, snapshot, snapshot);
  if (!attachment || !context) return undefined;
  return { ...attachment, retry: () => context.pool.retry(context.threadId, attachment.key) };
}
