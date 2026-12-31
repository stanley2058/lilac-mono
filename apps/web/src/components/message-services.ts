import { createContext, useContext } from "react";
import type {
  DisplayMessage,
  DisplayPart,
  DisplayStreamTarget,
} from "@stanley2058/lilac-client-protocol";
import type { AppProps } from "../types";

export type MessageServices = Pick<AppProps, "resourceUrl"> & {
  canEdit: boolean;
  upload?: AppProps["upload"];
  onAction: (
    messageId: string,
    part: Extract<DisplayPart, { type: "data-actions" }>,
    actionId: string,
  ) => void;
  onReaction: (messageId: string, emoji: string, active: boolean) => void;
  questions?: QuestionServices;
  /** Sends a message again that failed because its file never arrived. False when it could not. */
  onResend?: (message: DisplayMessage) => Promise<boolean>;
};
export type QuestionServices = {
  onReply: (messageId: string) => void;
};
export type QuestionReplyView = { messageId?: string };
export const QuestionReplyContext = createContext<QuestionReplyView>({});
export const MessageServicesContext = createContext<MessageServices | undefined>(undefined);
export const DisplayStreamContext = createContext<DisplayStreamTarget | undefined>(undefined);
/** A read-only view of a whole conversation has null, and the main timeline has no value. */
export const LinkedMessageContext = createContext<string | null | undefined>(undefined);
export function useMessageServices() {
  return useContext(MessageServicesContext)!;
}
