import type {
  Cursor,
  FetchOptions,
  PublishMessage,
  PublishOptions,
  PublishReceipt,
  RawClaimedRequestPublishOutcome,
  RawOutputStreamExpiry,
  RequestPublicationClaim,
  RequestPublicationClaimAbandonment,
  RequestPublicationClaimAcquisition,
  RequestPublicationConfirmation,
  RawMessageDecodeOutcome,
  SubscriptionOptions,
  Topic,
} from "./types";
import type { Result as ResultType } from "better-result";

import type {
  EventDeliveryDoneError,
  EventDeliveryStartFailed,
  EventDeliveryStopFailed,
  RawDeliveryDependencies,
  RawDeliveryHandler,
} from "./event-delivery";

/** Most app code should prefer `LilacBus` from `lilac-bus.ts`. */
export interface RawBus {
  publish<TData>(msg: PublishMessage<TData>, opts: PublishOptions): Promise<PublishReceipt>;

  acquireRequestPublicationClaim?(
    requestDeliveryId: string,
  ): Promise<RequestPublicationClaimAcquisition>;

  publishClaimedRequest?<TData>(
    msg: PublishMessage<TData>,
    opts: PublishOptions,
    claim: RequestPublicationClaim,
  ): Promise<RawClaimedRequestPublishOutcome>;

  /** Confirm the exact marker and atomically remove it with the live claim. */
  confirmRequestPublication?(
    claim: RequestPublicationClaim,
    expectedStreamId: string,
  ): Promise<RequestPublicationConfirmation>;

  /** Release the exact claim only when publication has not created a marker. */
  abandonRequestPublicationClaim?(
    claim: RequestPublicationClaim,
  ): Promise<RequestPublicationClaimAbandonment>;

  readOutputStreamExpiry?(topic: Topic): Promise<RawOutputStreamExpiry>;

  /**
   * Subscribe to a topic. The transport owns acknowledgement and applies the
   * handler's disposition. `park-pending` leaves durable entries in the PEL; it
   * does not schedule or imply automatic retry/reclamation. Durable `startFrom`
   * applies only when creating a group; it never resets an existing frontier.
   */
  subscribe(
    topic: Topic,
    opts: SubscriptionOptions,
    handler: RawDeliveryHandler,
    dependencies?: RawDeliveryDependencies,
  ): Promise<
    ResultType<
      {
        readonly done: Promise<ResultType<void, EventDeliveryDoneError>>;
        stop(): Promise<ResultType<void, EventDeliveryStopFailed>>;
      },
      EventDeliveryStartFailed
    >
  >;

  fetch(
    topic: Topic,
    opts: FetchOptions,
  ): Promise<{
    messages: Array<{
      msg: RawMessageDecodeOutcome;
      cursor: Cursor;
      evidence?: import("./event-dead-letter").EventTransportEvidence;
    }>;
    next?: Cursor;
  }>;

  watermark?(topic: Topic): Promise<Cursor | null>;

  /** Reclaim entries older than a durable tail checkpoint and every durable group frontier. */
  trimBeforeCheckpoint?(topic: Topic, checkpoint: Cursor, safetyMargin: number): Promise<number>;

  retireConsumerGroup?(
    topic: Topic,
    group: string,
    confirmSingleVersionRollout: boolean,
  ): Promise<"absent" | "destroyed">;

  close(): Promise<void>;
}
