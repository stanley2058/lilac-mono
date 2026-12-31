import { describe, expect, it, spyOn } from "bun:test";

import { BlobInvalidReference, type BlobHandleV1 } from "@stanley2058/lilac-blob-storage";
import { Logger } from "@stanley2058/simple-module-logger";
import { Result } from "better-result";

import {
  DiscordRequestDeliveryFailed,
  createDiscordRequestDelivery,
  DiscordRequestPublishAndCleanupFailed,
  publishBusRequest,
  requestFinder,
} from "../src/discord-request-router/publish";
import type { TestRequestDelivery } from "./helpers/request-delivery";
import { getTestBlobStore } from "../../blob-storage/tests/helpers/blob-store";
import type { SurfaceMessage } from "@stanley2058/lilac-surface-contracts/types";
import { projectAuthenticatedRequest } from "@stanley2058/lilac-surface-contracts/authenticated-request";
import { resolveAuthenticatedRequestSafetyMode } from "@stanley2058/lilac-surface-contracts/builtin-surface-protocols";
import { lilacEventTypes } from "@stanley2058/lilac-event-bus";

type Prepared = Awaited<
  ReturnType<Parameters<typeof createDiscordRequestDelivery>[0]["coordinator"]["prepareAndPublish"]>
>;

describe("Discord request delivery", () => {
  it.each([
    { status: "published", owner: "request", outcome: undefined },
    { status: "ambiguous", owner: "request", outcome: undefined },
    { status: "already-published", owner: "request", outcome: "already-handled" },
    { status: "ambiguous", owner: "an earlier request", outcome: "already-handled" },
    { status: "published", owner: "an earlier request", outcome: "already-handled" },
  ] as const)("answers $outcome when $owner is $status", async ({ status, owner, outcome }) => {
    const prepared = Result.ok({ status, record: { requestId: owner } }) as unknown as Prepared;
    const delivery = createDiscordRequestDelivery({
      store: undefined as never,
      coordinator: { prepareAndPublish: async () => prepared },
      publisher: undefined as never,
    });
    const answered = await delivery.prepareAndPublish({
      requestDeliveryId: "delivery",
      requestId: "request",
      envelope: undefined as never,
      inputHandles: [],
    });
    expect(answered.unwrap()).toBe(outcome);
  });
});

describe("requestFinder", () => {
  it.each(["ended", "queued:ended"])("finds the request behind a missed %s", (missedRequestId) => {
    const finder = requestFinder(
      {
        findMessage: () =>
          Result.ok({
            kind: "request",
            requestDeliveryId: "delivery",
            requestId: "asked-again",
            hasEnded: false,
            isUnread: false,
            missedRequestId,
          }),
      },
      "channel",
    );
    expect(finder.findRequestId("message")).toBe("asked-again");
    expect(finder.findMissedRequestId("message")).toBe("ended");
  });

  it("finds no request that has a message which no run took in", () => {
    const waiting = {
      kind: "request",
      requestDeliveryId: "delivery",
      requestId: "summarized",
      hasEnded: false,
      isUnread: true,
    } as const;
    const finder = requestFinder({ findMessage: () => Result.ok(waiting) }, "channel");
    expect(finder.findRequestId("message")).toBeNull();
  });
});

describe("Discord prepared request publication", () => {
  it.each(["prompt", "followUp", "steer", "interrupt"] as const)(
    "preserves origin and configured safety for %s publication",
    async (queue) => {
      const originMessage: SurfaceMessage = {
        ref: { platform: "discord", channelId: "channel", messageId: "message" },
        session: { platform: "discord", channelId: "channel" },
        userId: "sender",
        text: "continue",
        ts: 1,
      };
      for (const origin of [originMessage, null]) {
        let publications = 0;
        const result = await publishBusRequest({
          logger: new Logger({ module: "discord-request-origin-test" }),
          blobStore: await getTestBlobStore(),
          requestDelivery: {
            prepareAndPublish: async ({ envelope }) => {
              publications += 1;
              const projection = projectAuthenticatedRequest({
                id: "event-1",
                topic: "cmd.request",
                type: lilacEventTypes.CmdRequestMessage,
                key: "discord:channel:message",
                ts: 1,
                headers: envelope.headers,
                data: envelope.data,
              }).unwrap();
              expect(projection?.authenticatedOrigin?.userId).toBe(origin?.userId);
              expect(projection?.verifiedIngress).toBe(origin !== null);
              for (const safetyMode of ["trusted", "restricted"] as const) {
                expect(
                  resolveAuthenticatedRequestSafetyMode({
                    projection: projection!,
                    assertedSafetyMode: safetyMode,
                    correlatedAuthority: true,
                  }),
                ).toBe(origin ? safetyMode : "restricted");
              }
              return Result.ok(undefined);
            },
          },
          input: {
            requestDeliveryId: crypto.randomUUID(),
            requestId: "discord:channel:message",
            sessionId: "channel",
            sessionConfigId: "channel",
            queue,
            triggerType: "reply",
            sessionMode: "mention",
            messages: [{ role: "user", content: "continue" }],
            inputHandles: [],
            corePrimaryLineage: {
              state: "fresh-only",
              lineageVersion: 2,
              currentCanonicalStart: 0,
              reason: "test",
            },
            originMessage: origin,
            raw: { authenticatedOrigin: { ...originMessage, userId: "stale-sender" } },
          },
        });
        expect(result.isOk()).toBe(true);
        expect(publications).toBe(1);
      }
    },
  );

  it("validates the envelope and derives pending input handles before delivery", async () => {
    const requestDeliveryId = crypto.randomUUID();
    const handle: BlobHandleV1 = {
      version: 1,
      objectId: "b1_0123456789abcdef0123456789abcdef",
    };
    const delivered = Promise.withResolvers<void>();
    const requestDelivery: TestRequestDelivery = {
      async prepareAndPublish(input) {
        expect(input.requestDeliveryId).toBe(requestDeliveryId);
        expect(input.requestId).toBe("request-1");
        expect(input.envelope.data.requestDeliveryId).toBe(requestDeliveryId);
        expect(input.envelope.headers).toEqual({
          request_id: "request-1",
          session_id: "session-1",
          request_client: "discord",
        });
        expect(input.inputHandles).toEqual([handle]);
        delivered.resolve();
        return Result.ok(undefined);
      },
    };

    const published = await publishBusRequest({
      logger: new Logger({ module: "discord-request-publish-test" }),
      blobStore: await getTestBlobStore(),
      requestDelivery,
      input: {
        requestDeliveryId,
        requestId: "request-1",
        sessionId: "session-1",
        sessionConfigId: "config-1",
        queue: "prompt",
        triggerType: "mention",
        sessionMode: "mention",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "inspect" },
              {
                type: "blob",
                blob: handle,
                mediaType: "text/plain",
                filename: "input.txt",
              },
            ],
          },
        ],
        inputHandles: [handle],
        corePrimaryLineage: {
          state: "fresh-only",
          lineageVersion: 2,
          currentCanonicalStart: 0,
          reason: "test",
        },
        originMessage: null,
        raw: {},
      },
    });

    expect(published.status).toBe("ok");
    await delivered.promise;
  });

  it("returns a typed failure when the prepared envelope is invalid", async () => {
    let called = false;
    const requestDelivery: TestRequestDelivery = {
      async prepareAndPublish() {
        called = true;
        return Result.ok(undefined);
      },
    };

    const blobStore = await getTestBlobStore();
    const handle: BlobHandleV1 = {
      version: 1,
      objectId: "b1_fedcba9876543210fedcba9876543210",
    };
    const deleted: BlobHandleV1[] = [];
    const originalDelete = blobStore.delete.bind(blobStore);
    const deleteBlob = spyOn(blobStore, "delete").mockImplementation(async (target) => {
      if (!("sha256" in target)) deleted.push(target);
      return originalDelete(target);
    });

    const publishInvalid = () =>
      publishBusRequest({
        logger: new Logger({ module: "discord-request-publish-test" }),
        blobStore,
        requestDelivery,
        input: {
          requestDeliveryId: "not-a-uuid",
          requestId: "request-1",
          sessionId: "session-1",
          sessionConfigId: "config-1",
          queue: "prompt",
          triggerType: "mention",
          sessionMode: "mention",
          messages: [
            {
              role: "user",
              content: [{ type: "blob", blob: handle, mediaType: "text/plain" }],
            },
          ],
          inputHandles: [handle],
          corePrimaryLineage: {
            state: "fresh-only",
            lineageVersion: 2,
            currentCanonicalStart: 0,
            reason: "test",
          },
          originMessage: null,
          raw: {},
        },
      });

    const published = await publishInvalid();
    expect(called).toBe(false);
    expect(deleted).toEqual([handle]);
    expect(published.status).toBe("error");
    if (published.status === "error") {
      expect(published.error).toBeInstanceOf(DiscordRequestDeliveryFailed);
    }

    const cleanupFailure = new BlobInvalidReference({
      message: "forced cleanup failure",
    });
    deleteBlob.mockResolvedValue(Result.err(cleanupFailure));
    const unclean = await publishInvalid();
    const error = unclean.match({ ok: () => undefined, err: (failure) => failure });
    if (!DiscordRequestPublishAndCleanupFailed.is(error)) throw new Error("expected both failures");
    expect(error.primary).toBeInstanceOf(DiscordRequestDeliveryFailed);
    expect(error.cleanup.failures).toEqual([cleanupFailure]);
    deleteBlob.mockRestore();
  });

  it("preserves request handles when durable publication returns an ambiguous failure", async () => {
    const blobStore = await getTestBlobStore();
    const handle: BlobHandleV1 = {
      version: 1,
      objectId: "b1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    };
    const deleteBlob = spyOn(blobStore, "delete");
    const publicationFailure = new DiscordRequestDeliveryFailed({
      message: "durable publication outcome is ambiguous",
    });

    const published = await publishBusRequest({
      logger: new Logger({ module: "discord-request-publish-test" }),
      blobStore,
      requestDelivery: {
        async prepareAndPublish() {
          return Result.err(publicationFailure);
        },
      },
      input: {
        requestDeliveryId: crypto.randomUUID(),
        requestId: "request-1",
        sessionId: "session-1",
        sessionConfigId: "config-1",
        queue: "prompt",
        triggerType: "mention",
        sessionMode: "mention",
        messages: [
          {
            role: "user",
            content: [{ type: "blob", blob: handle, mediaType: "text/plain" }],
          },
        ],
        inputHandles: [handle],
        corePrimaryLineage: {
          state: "fresh-only",
          lineageVersion: 2,
          currentCanonicalStart: 0,
          reason: "test",
        },
        originMessage: null,
        raw: {},
      },
    });

    expect(published).toEqual(Result.err(publicationFailure));
    expect(deleteBlob).not.toHaveBeenCalled();
    deleteBlob.mockRestore();
  });
});
