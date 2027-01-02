import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { BlobStore } from "@stanley2058/lilac-blob-storage";
import type { LilacBus } from "@stanley2058/lilac-event-bus";
import type { createCoreRequestDelivery } from "@stanley2058/lilac-request-delivery";
import type { NativeAttachmentOutput } from "@stanley2058/lilac-surface-native/tool-port";
import type { CoreProduction, Production } from "../production";

/** Sends a file as the tool `attachment.add_files` does, which an agent calls over the tool server. */
export function fileSender(input: {
  readonly core: CoreProduction;
  readonly bus: LilacBus;
  readonly blobStore: BlobStore;
  readonly coordinator: ReturnType<typeof createCoreRequestDelivery>["coordinator"];
  readonly directory: string;
  readonly Result: Production["Result"];
  /** The surface of web clients, where Core has one. */
  readonly nativeOutput?: NativeAttachmentOutput;
}): (file: string, context: unknown) => Promise<void> {
  const { core, bus, blobStore, coordinator, directory, Result, nativeOutput } = input;
  const tool = new core.attachment.Attachment({
    bus,
    blobStore,
    ...(nativeOutput ? { nativeOutput } : {}),
    outputLifecycle: {
      registerOutputHandle({ requestDeliveryId, handle, mimeType, filename }) {
        const registered = coordinator.registerOutputHandle({
          requestDeliveryId: requestDeliveryId!,
          handle,
          metadata: { mimeType, ...(filename ? { filename } : {}) },
        });
        return registered.isErr() ? Result.err(registered.error as never) : Result.ok(undefined);
      },
    },
  });
  return async (file, context) => {
    const { safetyMode, sessionId } = context as {
      readonly safetyMode?: string;
      readonly sessionId?: string;
    };
    const isRestricted = safetyMode === "restricted";
    const source = path.join(directory, file);
    if (isRestricted) {
      // Such a session can send only files of its own directory, so its agent makes the file there.
      const own = core.toolPaths.resolveRestrictedSessionTmpDir(sessionId);
      await mkdir(own, { recursive: true });
      await copyFile(source, path.join(own, file));
    }
    const sent = await tool.call(
      "attachment.add_files",
      { paths: [isRestricted ? `/tmp/${file}` : source] },
      {
        context: {
          ...(context as object),
          cwd: directory,
          // The tool server proves by the capability of the run that the request is one of Core.
          serverOwnedRequest: true,
        } as never,
      },
    );
    if (sent.isErr()) throw new Error(sent.error.message);
  };
}
