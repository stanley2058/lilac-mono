import { type OptimisticTurn } from "../optimistic-turns";
import { type MessageServices } from "./message-services";
import { createContext, type ReactNode, useMemo } from "react";
import type { NativeClient } from "@stanley2058/lilac-client";
import type { RewindRestriction } from "../rewind-policy";
import { type OutlineSource } from "../timeline-outline";

export const RewindContext = createContext<{
  restriction?: RewindRestriction;
  disabled?: boolean;
}>({});

export type TimelineProps = MessageServices & {
  rewindRestriction?: RewindRestriction;
  rewindDisabled?: boolean;
  header?: ReactNode;
  footer?: ReactNode;
  trailing?: ReactNode;
  client: Pick<NativeClient, "thread" | "hydrate" | "loadTurnPage" | "subscribe">;
  threadId: string;
  onRewind: (turnId: string) => void;
  onLatestVisibleChange?: (visible: boolean) => void;
  emptyMessage?: string;
  emptyContent?: ReactNode;
  centerEmpty?: boolean;
  optimisticTurn?: OptimisticTurn;
  onOptimisticResolved?: () => void;
  timestamps?: boolean;
  /** The rail stays hidden without one. */
  outline?: OutlineSource;
};
export type TimelineServices = Pick<
  TimelineProps,
  "client" | "threadId" | "onRewind" | "timestamps"
> & {
  measureTurn: (content: HTMLElement) => void;
};
export const TimelineContext = createContext<TimelineServices | undefined>(undefined);
export function useMessageServicesValue({
  canEdit,
  resourceUrl,
  upload,
  onAction,
  onReaction,
  questions,
  onResend,
}: MessageServices) {
  return useMemo(
    () => ({
      canEdit,
      resourceUrl,
      upload,
      onAction,
      onReaction,
      questions,
      onResend,
    }),
    [canEdit, resourceUrl, upload, onAction, onReaction, questions, onResend],
  );
}
