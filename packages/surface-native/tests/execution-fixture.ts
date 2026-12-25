import { Database } from "bun:sqlite";
import { type BlobStore } from "@stanley2058/lilac-blob-storage";
import { Result, type Result as ResultType } from "better-result";
import {
  EventPublishContractInvalid,
  EventPublishTransportFailed,
  lilacEventTypes,
  storedMessagesV1Schema,
  type CmdRequestMessageData,
  type LilacBus,
  type StoredMessageV1,
} from "@stanley2058/lilac-event-bus";
import { createNativeExecution } from "../src/execution";
import { selectNativeRunMessages } from "../src/turn-transcript";
import { TemporaryTranscriptStore } from "../../transcript/tests/helpers/migrated-transcript-db";
import { NativeStore } from "@stanley2058/lilac-native-store/store";
import { NativeSurfaceStore } from "@stanley2058/lilac-native-store/store-surface";

export function value<T, E>(result: ResultType<T, E>): T {
  return result.match({
    ok: (item) => item,
    err: (error) => {
      throw error;
    },
  });
}

export function fixture(
  blobStore?: BlobStore,
  direct = false,
  deliveryState?: Parameters<typeof createNativeExecution>[0]["deliveryState"],
) {
  let now = 1_000;
  let maxAgeMs: number | undefined;
  let dmGapMs: number | undefined;
  const database = new Database(":memory:");
  const store = new NativeStore(database, () => now);
  value(store.initialize());
  const surface = new NativeSurfaceStore(database, store);
  value(surface.initialize());
  value(
    store.upsertUser({
      id: "owner",
      providerId: "owner",
      displayName: "Owner",
      role: "owner",
      toolMode: "full",
    }),
  );
  value(
    store.upsertUser({
      id: "guest",
      providerId: "guest",
      displayName: "Guest",
      role: "participant",
      toolMode: "full",
    }),
  );
  value(
    store.upsertUser({
      id: "lilac",
      providerId: "lilac",
      displayName: "Lilac",
      role: "service",
      toolMode: "full",
    }),
  );
  const thread = value(
    direct
      ? store.ensureDirectThread("owner")
      : store.createThread("owner", { commandId: crypto.randomUUID() }),
  );
  const transcripts = new TemporaryTranscriptStore();
  const published: { data: CmdRequestMessageData; headers: Record<string, string> }[] = [];
  let cancellations = 0;
  let cancellationFailure: Error | undefined;
  let cancellationWait: (() => Promise<void>) | undefined;
  type PublicationFailure = EventPublishContractInvalid | EventPublishTransportFailed;
  let publicationFailure: PublicationFailure | undefined;
  let failsPublication = (_headers: Record<string, string>) => true;
  const warnings: { message: string; error: Error }[] = [];
  const bus: Pick<LilacBus, "publish"> = {
    publish: async (type, data, options) => {
      if (type === lilacEventTypes.CmdRequestMessage) {
        published.push({ data: data as CmdRequestMessageData, headers: options?.headers ?? {} });
      }
      if (publicationFailure && failsPublication(options?.headers ?? {}))
        return Result.err(publicationFailure);
      return Result.ok({
        id: String(published.length),
        cursor: String(published.length),
        topic: "cmd.request" as never,
      });
    },
  };
  const execution = createNativeExecution({
    store,
    transcriptStore: transcripts,
    blobStore,
    bus,
    now: () => now,
    getOldMessageSelectionMaxAgeMs: () => maxAgeMs,
    getDmContextGapMs: () => dmGapMs ?? 7_200_000,
    ...(deliveryState ? { deliveryState } : {}),
    warn: (message, error) => {
      warnings.push({ message, error });
    },
    runner: () => ({
      cancelNativeSession: async () => {
        cancellations += 1;
        await cancellationWait?.();
        return cancellationFailure ? Result.err(cancellationFailure) : Result.ok(undefined);
      },
    }),
  });
  const submit = (
    text: string,
    mode: "prompt" | "steer" | "followup" = "prompt",
    attachmentIds: string[] = [],
    actor = "owner",
    threadId = thread.id,
  ) =>
    value(
      store.acceptInput(
        actor,
        {
          threadId,
          commandId: crypto.randomUUID(),
          historyGeneration: value(store.getThreadRecord(threadId)).historyGeneration,
          text,
          mode,
          attachmentIds,
          skillIds: [],
        },
        {
          resolvedModelRequest: {
            alias: "main",
            spec: "openai/pinned-model",
            provider: "openai",
            modelId: "pinned-model",
            reasoningDisplay: "simple",
            providerOptions: { openai: { temperature: 0.2 } },
          },
        },
      ),
    );
  const request = (index = published.length - 1) => {
    const item = published[index]!;
    return {
      requestId: item.headers.request_id!,
      sessionId: item.headers.session_id!,
      requestDeliveryId: item.data.requestDeliveryId,
      raw: item.data.raw,
    };
  };
  const sent = (index = published.length - 1) =>
    storedMessagesV1Schema.parse(published[index]!.data.messages);
  /** Completes a published run. Its transcript defaults to the messages it was sent plus an answer. */
  const finish = async (
    options: {
      index?: number;
      answer?: string;
      messages?: readonly StoredMessageV1[];
      /** Save only the messages of this turn, as native runs do. */
      turnRow?: boolean;
    } = {},
  ) => {
    const index = options.index ?? published.length - 1;
    const run = request(index);
    const history = sent(index);
    const all = [...history, { role: "assistant" as const, content: options.answer ?? "answer" }];
    const row = options.turnRow ? selectNativeRunMessages(all, run.requestId, history) : all;
    value(
      transcripts.saveRequestTranscript({
        ...run,
        requestClient: "native",
        messages: options.messages ?? row,
      }),
    );
    value(await execution.runnerLifecycle.settled(run, "completed"));
  };
  return {
    store,
    surface,
    transcripts,
    thread,
    execution,
    published,
    warnings,
    submit,
    request,
    sent,
    finish,
    cancellations: () => cancellations,
    waitForCancellation: (wait?: () => Promise<void>) => {
      cancellationWait = wait;
    },
    setNow: (value: number) => {
      now = value;
    },
    setMaxAge: (value: number | undefined) => {
      maxAgeMs = value;
    },
    setDmGap: (value: number) => {
      dmGapMs = value;
    },
    failPublication: (error?: PublicationFailure, matches = failsPublication) => {
      publicationFailure = error;
      failsPublication = matches;
    },
    failCancellation: (error?: Error) => {
      cancellationFailure = error;
    },
    close: () => {
      store.close();
      transcripts.close();
    },
  };
}
