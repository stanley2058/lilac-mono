import { TaggedError, type Result as ResultType } from "better-result";

import type { SurfaceOperationError } from "./adapter";
import type {
  MsgRefFor,
  RegisteredSurfacePlatform,
  SessionRefFor,
  SurfacePrincipal,
} from "./types";
import type { QuestionRequest, QuestionHandle, QuestionServiceError } from "./question-domain";

export type SurfaceQuestionOption = {
  readonly index: number;
  readonly label: string;
  readonly description: string;
  readonly token: string;
};

export type SurfaceQuestionPrompt = {
  readonly ordinal: number;
  readonly total: number;
  readonly header: string;
  readonly question: string;
  readonly options: readonly SurfaceQuestionOption[];
  readonly customToken: string;
};

export type SurfaceQuestionTerminalState = "cancelled" | "expired" | "interrupted";

export type SurfaceQuestionSummary = {
  readonly answers: readonly {
    readonly header: string;
    readonly answer:
      | { readonly kind: "option"; readonly label: string }
      | { readonly kind: "custom" };
  }[];
};

export type SurfaceQuestionInteractionUpdate =
  | { readonly state: "pending"; readonly prompt: SurfaceQuestionPrompt }
  | { readonly state: "answered"; readonly summary: SurfaceQuestionSummary };

export type SurfaceQuestionInteractionUpdater = (
  update: SurfaceQuestionInteractionUpdate,
) => Promise<ResultType<void, SurfaceOperationError>>;

export type SurfaceQuestionFinishInput<P extends RegisteredSurfacePlatform> = {
  readonly messageRef: MsgRefFor<P>;
  readonly state: SurfaceQuestionTerminalState;
};

export type SurfaceQuestionAnswer<P extends RegisteredSurfacePlatform> = {
  readonly platform: P;
  readonly channelId: string;
  readonly messageRef: MsgRefFor<P>;
  readonly principal: SurfacePrincipal & { readonly platform: P };
  readonly token: string;
  readonly answer:
    | { readonly kind: "option"; readonly optionIndex: number }
    | { readonly kind: "custom"; readonly text: string };
};

export type SurfaceQuestionActivity<P extends RegisteredSurfacePlatform> = Omit<
  SurfaceQuestionAnswer<P>,
  "answer"
>;

export type SurfaceQuestionAnswerDisposition = "accepted" | "not-found" | "stale" | "unauthorized";

export class SurfaceQuestionAnswerHandlingFailed extends TaggedError(
  "SurfaceQuestionAnswerHandlingFailed",
)<{
  readonly message: string;
}> {}

export type SurfaceQuestionAnswerHandler<P extends RegisteredSurfacePlatform> = (
  answer: SurfaceQuestionAnswer<P>,
  updateInteraction: SurfaceQuestionInteractionUpdater,
) => Promise<ResultType<SurfaceQuestionAnswerDisposition, SurfaceQuestionAnswerHandlingFailed>>;

export type SurfaceQuestionActivityHandler<P extends RegisteredSurfacePlatform> = (
  activity: SurfaceQuestionActivity<P>,
) => Promise<ResultType<SurfaceQuestionAnswerDisposition, SurfaceQuestionAnswerHandlingFailed>>;

export type SurfaceQuestionAnswerSubscription = {
  stop(): Promise<void>;
};

export type SurfaceQuestionPort<P extends RegisteredSurfacePlatform> = {
  begin?(input: QuestionRequest): Promise<ResultType<QuestionHandle, QuestionServiceError>>;
  present(input: {
    readonly sessionRef: SessionRefFor<P>;
    readonly requestId: string;
    readonly questionCallId: string;
    readonly userId: string;
    readonly mode: "sync" | "deferred";
    readonly replyTo?: MsgRefFor<P>;
    readonly prompt: SurfaceQuestionPrompt;
  }): Promise<ResultType<MsgRefFor<P>, SurfaceOperationError>>;
  update(input: {
    readonly messageRef: MsgRefFor<P>;
    readonly update: SurfaceQuestionInteractionUpdate;
  }): Promise<ResultType<void, SurfaceOperationError>>;
  finish(input: SurfaceQuestionFinishInput<P>): Promise<ResultType<void, SurfaceOperationError>>;
  /**
   * Finds the card of a `present` that nobody has heard back from: posts the end of the question under the name of its
   * card, and so gets the card, as it is, when there is one.
   */
  presentEnd(input: {
    readonly sessionRef: SessionRefFor<P>;
    readonly questionCallId: string;
    readonly state: SurfaceQuestionTerminalState;
    readonly presentedAt: number;
  }): Promise<ResultType<MsgRefFor<P>, SurfaceOperationError>>;
  /** The same after the surface has forgotten the name: finds the card by the token of one of its buttons. */
  findCard?(input: {
    readonly sessionRef: SessionRefFor<P>;
    readonly postedAfter: number;
    readonly hasToken: (token: string) => boolean;
  }): Promise<ResultType<MsgRefFor<P> | null, SurfaceOperationError>>;
  subscribeAnswers(
    handler: SurfaceQuestionAnswerHandler<P>,
    handleActivity: SurfaceQuestionActivityHandler<P>,
    handleDismiss?: SurfaceQuestionActivityHandler<P>,
  ): Promise<SurfaceQuestionAnswerSubscription>;
};

export type RegisteredSurfaceQuestionPort = SurfaceQuestionPort<RegisteredSurfacePlatform>;
